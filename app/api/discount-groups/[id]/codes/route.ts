import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { serviceForShop } from '@/lib/shopify-session'
import { getSessionOr401 } from '@/lib/session-token'
import { DiscountCodeRequest } from '@/lib/types'

function generateCodes(prefix: string, count: number) {
  const codes: string[] = []
  const ts = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  for (let i = 0; i < count; i++) {
    const suffix = (i + 1).toString(36).toUpperCase().padStart(3, '0')
    codes.push(`${prefix}-${ts}-${suffix}`)
  }
  return codes
}

function normalizeCodes(codes: string[]) {
  const seen = new Set<string>()
  return codes
    .map(c => c.trim().toUpperCase())
    .filter(c => c.length > 0 && !seen.has(c) && seen.add(c))
}

function buildDiscountInput(group: any): DiscountCodeRequest {
  return {
    discountType: group.discountType,
    discountValue: group.discountValue,
    minimumOrderAmount: group.minimumOrderAmount,
    startsAt: group.startsAt ? group.startsAt.toISOString() : undefined,
    endsAt: group.endsAt ? group.endsAt.toISOString() : undefined,
    customerSelection: group.customerSelection,
    appliesTo: 'collection',
    singleItem: group.singleItem,
    excludedTags: group.excludedTags,
  }
}

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  const { response: authError } = await getSessionOr401(request)
  if (authError) return authError
  try {
    const group = await prisma.discountGroup.findUnique({
      where: { id: params.id },
      select: {
        codes: {
          orderBy: { code: 'asc' },
          select: { code: true, redeemedAt: true, deletedAt: true },
        },
      },
    })
    if (!group) return NextResponse.json({ error: 'Discount group not found' }, { status: 404 })

    const cell = (value: string) => {
      const safe = /^[\s]*[=+@-]/.test(value) || /^[\t\r\n]/.test(value) ? `'${value}` : value
      return `"${safe.replace(/"/g, '""')}"`
    }
    const rows = [
      ['Code', 'Status', 'Redeemed at (UTC)', 'Removed at (UTC)'],
      ...group.codes.map(code => [
        code.code,
        code.redeemedAt ? 'Redeemed' : code.deletedAt ? 'Removed' : 'Unused',
        code.redeemedAt?.toISOString() || '',
        code.deletedAt?.toISOString() || '',
      ]),
    ]
    return new NextResponse('\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="discount-codes.csv"',
        'Cache-Control': 'no-store',
      },
    })
  } catch (error) {
    console.error('Error exporting discount codes:', error)
    return NextResponse.json({ error: 'Failed to download discount codes' }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const { response: authError } = await getSessionOr401(request)
  if (authError) return authError
  try {
    const body = await request.json()
    const mode = body.mode || 'add'
    // Optional: limit Shopify pushes to a single store so the client can spread
    // large batches across multiple requests (serverless time limit).
    const shopDomain = typeof body.shopDomain === 'string' ? body.shopDomain.trim().toLowerCase() : null

    const group = await prisma.discountGroup.findUnique({
      where: { id: params.id },
      include: { shopDiscounts: { include: { shop: true } }, codes: true },
    })

    if (!group) {
      return NextResponse.json({ error: 'Discount group not found' }, { status: 404 })
    }

    let newCodes: string[] = []
    if (Array.isArray(body.codes)) {
      newCodes = normalizeCodes(body.codes)
    } else if (body.generate && typeof body.generate.prefix === 'string' && typeof body.generate.count === 'number') {
      newCodes = generateCodes(body.generate.prefix, body.generate.count)
    }

    if (newCodes.length === 0) {
      return NextResponse.json({ error: 'No codes provided' }, { status: 400 })
    }

    if (newCodes.length > 1000) {
      return NextResponse.json({ error: 'Maximum 1000 codes allowed per operation' }, { status: 400 })
    }

    const usedCodes = new Set(group.codes.filter(c => c.redeemedAt).map(c => c.code.toUpperCase()))

    // Disconnected (uninstalled) stores keep their ShopDiscount rows but must
    // not receive Shopify calls — serviceForShop returns null for them anyway.
    const activeShopDiscounts = group.shopDiscounts.filter(sd => !sd.shop.uninstalledAt)

    if (mode === 'replace') {
      // delete existing discount nodes and recreate
      for (const shopDiscount of activeShopDiscounts) {
        try {
          const service = serviceForShop(shopDiscount.shop)
          await service.deleteDiscountCodeNode(shopDiscount.shopifyDiscountId)
        } catch (err) {
          console.error(`Failed to delete existing discount on ${shopDiscount.shop.shopDomain}:`, err)
        }
      }

      await prisma.shopDiscount.deleteMany({ where: { discountGroupId: group.id } })
      await prisma.discountCode.deleteMany({ where: { discountGroupId: group.id } })

      const discountInput = buildDiscountInput(group)
      const storeResults = []

      for (const shop of activeShopDiscounts.map(sd => sd.shop)) {
        if (!group.singleItem && !shop.collectionId) {
          storeResults.push({ shop: shop.shopDomain, success: false, error: 'No collection ID configured' })
          continue
        }

        try {
          const service = serviceForShop(shop)
          const nodeId = await service.createGroupDiscount(group.title, discountInput, newCodes, shop.collectionId || undefined)
          await prisma.shopDiscount.create({
            data: {
              discountGroupId: group.id,
              shopId: shop.id,
              shopifyDiscountId: nodeId,
            },
          })
          storeResults.push({ shop: shop.shopDomain, success: true })
        } catch (err) {
          console.error(`Failed to recreate discount on ${shop.shopDomain}:`, err)
          storeResults.push({ shop: shop.shopDomain, success: false, error: (err as Error).message })
        }
      }

      await prisma.discountCode.createMany({
        data: newCodes.map(code => ({ discountGroupId: group.id, code })),
      })

      return NextResponse.json({ mode: 'replace', codes: newCodes, storeResults })
    }

    if (mode === 'remove') {
      const activeCodes = new Set(
        group.codes.filter(c => !c.deletedAt).map(c => c.code.toUpperCase())
      )
      const toRemove = newCodes.filter(c => activeCodes.has(c))
      const missing = newCodes.filter(c => !activeCodes.has(c))

      const storeResults = []
      for (const shopDiscount of activeShopDiscounts) {
        const service = serviceForShop(shopDiscount.shop)
        const failures: { code: string; error: string }[] = []
        for (const code of toRemove) {
          try {
            await service.removeRedeemCode(shopDiscount.shopifyDiscountId, code)
          } catch (err) {
            console.error(`Failed to remove ${code} on ${shopDiscount.shop.shopDomain}:`, err)
            failures.push({ code, error: (err as Error).message })
          }
        }
        storeResults.push({
          shop: shopDiscount.shop.shopDomain,
          success: failures.length === 0,
          errors: failures.length ? failures : undefined,
        })
      }

      if (toRemove.length > 0) {
        await prisma.discountCode.updateMany({
          where: { discountGroupId: group.id, code: { in: toRemove } },
          data: { deletedAt: new Date() },
        })
      }

      return NextResponse.json({ mode: 'remove', removed: toRemove, missing, storeResults })
    }

    // add or block. Codes already in the DB are NOT skipped — a code can exist
    // in the DB without ever reaching Shopify (e.g. an interrupted chunked push
    // after group creation). Per-store dedupe happens against the node's actual
    // code list below, so re-pushing a synced code is a harmless no-op.
    const toAdd: string[] = []
    for (const code of newCodes) {
      if (mode === 'block' && usedCodes.has(code)) continue
      toAdd.push(code)
    }

    if (toAdd.length === 0) {
      return NextResponse.json({ added: [], skipped: newCodes, mode })
    }

    const targetShopDiscounts = shopDomain
      ? activeShopDiscounts.filter(sd => sd.shop.shopDomain === shopDomain)
      : activeShopDiscounts

    if (shopDomain && targetShopDiscounts.length === 0) {
      return NextResponse.json({ error: 'No discount found for that store' }, { status: 404 })
    }

    // Record the codes in the DB before pushing to Shopify. If the function is
    // killed mid-push, the DB still reflects the intended code list and the
    // storeResults flag which stores missed it.
    await prisma.discountCode.createMany({
      data: toAdd.map(code => ({ discountGroupId: group.id, code })),
      skipDuplicates: true,
    })
    // Resurrect codes that were previously soft-deleted
    await prisma.discountCode.updateMany({
      where: { discountGroupId: group.id, code: { in: toAdd }, deletedAt: { not: null } },
      data: { deletedAt: null },
    })

    const storeResults = []
    for (const shopDiscount of targetShopDiscounts) {
      try {
        const service = serviceForShop(shopDiscount.shop)
        const shopifyCodes = await service.getRedeemCodes(shopDiscount.shopifyDiscountId)
        const missing = toAdd.filter(c => !shopifyCodes.has(c))
        if (missing.length) {
          await service.addRedeemCodes(shopDiscount.shopifyDiscountId, missing)
        }
        storeResults.push({ shop: shopDiscount.shop.shopDomain, success: true })
      } catch (err) {
        console.error(`Failed to add codes to ${shopDiscount.shop.shopDomain}:`, err)
        storeResults.push({ shop: shopDiscount.shop.shopDomain, success: false, error: (err as Error).message })
      }
    }

    return NextResponse.json({
      mode,
      added: toAdd,
      skipped: newCodes.filter(c => !toAdd.includes(c)),
      storeResults,
    })
  } catch (error) {
    console.error('Error updating discount codes:', error)
    return NextResponse.json({ error: 'Failed to update discount codes: ' + (error as Error).message }, { status: 500 })
  }
}
