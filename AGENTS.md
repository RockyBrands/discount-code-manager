# Project notes

## Commands

- `npm run dev` — local dev server (needs `.env.local`)
- `npm run type-check` — TypeScript check
- `npm run build` — production build (Netlify runs `prisma generate && npm run build`)
- `npm run prisma:generate` — regenerate Prisma client after schema changes
- Function extension (`extensions/single-item-discount`): `npm install` once, then
  `npm run build` (compiles to wasm via Shopify CLI) and `npm run test` (vitest fixtures)

## Architecture

- Next.js 14 app dir + Prisma/Postgres on Neon. Runtime queries go through
  `@prisma/adapter-neon` over WebSocket/443 (works on networks that block
  outbound 5432). `DATABASE_URL` pooled, `DIRECT_URL` unpooled for
  `prisma migrate deploy` (Netlify build runs it; locally 5432 may be blocked —
  apply SQL via the Neon console or the ws pool).
- Embedded Shopify app: App Bridge (CDN) issues session-token JWTs; `app/providers.tsx`
  attaches `Authorization: Bearer <token>` to same-origin `/api` fetches and bounces
  non-embedded visits through `/api/shopify/auth`. API routes call
  `getSessionOr401` from `lib/session-token.ts` (verifies HS256 JWT against
  `SHOPIFY_API_SECRET`, checks `aud`/`exp`/`dest`, and requires the shop to be
  installed). Public paths: `/api/shopify`, `/api/webhooks`, `/api/internal`.
  `middleware.ts` only forwards top-level `/?shop&hmac` hits into OAuth.
- OAuth install flow: `/api/shopify/auth` → `/api/shopify/callback`. Tokens are encrypted
  (AES-256-GCM, `TOKEN_ENCRYPTION_KEY`) and stored on `Shop` rows. Use `serviceForShop(shop)`
  from `lib/shopify-session.ts` — never read `shop.accessToken` directly.
- Cross-store redemption: `orders/create` webhook marks `DiscountCode.redeemedAt` and
  enqueues `CodeRemovalJob`s; `lib/redemption.ts#processPendingRemovals` deletes the code
  on every store (deactivates the discount when it's the last code). Runs inline after the
  webhook plus via Netlify background function `redemption-worker` and scheduled
  `redemption-sweep` (every 5 min) through `/api/internal/process-removals`
  (authed by `INTERNAL_SHARED_SECRET`).
- DB schema lives in `prisma/schema.prisma`; standard Prisma migrations in
  `prisma/migrations/` applied by `prisma migrate deploy` in the Netlify build.
  Create new ones locally with `npx prisma migrate dev` against `DIRECT_URL`.
- `shopify.app.toml` — app config: scopes, OAuth redirect, webhook subscriptions,
  compliance webhook URIs. Replace `REPLACE_WITH_*` placeholders; use a custom app with
  Plus organization distribution.

## Discount function

`extensions/single-item-discount` — Shopify Discount Function (`cart.lines.discounts.generate.run`
plus `cart.delivery-options.discounts.generate.run` for free economy shipping). There is no separate
order-discount target: order-level discounts are emitted as `orderDiscountsAdd` operations from the
cart-lines run when the discount has the `ORDER` class, using `orderSubtotal.excludedCartLineIds` to
keep tagged/out-of-collection items out of the discount base. Config lives in the discount's
`$app.function-configuration` JSON metafield:
`{ percentage, excludedTags, collectionIds, minimumSubtotal, maxDiscountAmount, freeShipping }`.
Groups with `singleItem=true` (classes `PRODUCT`[+`SHIPPING`]) or `orderLevel=true`
(classes `ORDER`[+`SHIPPING`]) are created via `discountCodeAppCreate` (functionHandle
`single-item-discount`); other groups use `discountCodeBasicCreate` scoped to each shop's
`collectionId`. Update requires `shopify app deploy` from repo root after Partner Dashboard auth.

## Gotchas

- `Shop.collectionId` is stored as entered (usually the bare numeric ID);
  `normalizeCollectionId` in `lib/shopify.ts` upgrades it to a
  `gid://shopify/Collection/...` GID at every use site. A non-GID value in the
  function metafield's `collectionIds` makes `inAnyCollection` fail the whole
  function run at checkout ("isn't working right now").
- Code pushes are deduped against the Shopify node's actual codes
  (`getRedeemCodes`), never the DB — a `DiscountCode` row can exist without
  the code ever reaching Shopify (interrupted chunked push), so DB-presence
  must not skip the push.
- Percentage values: the Admin API expects fractions (0.5 = 50%) for basic discounts;
  the function metafield stores whole percentages (50).
- `DiscountCodeRequest.singleItem` / `orderLevel` only support `discountType: 'percentage'` and are
  mutually exclusive. Free shipping and max-discount caps require one of them (function-based).
- Shopify admin GraphQL version: `2026-07` (`SHOPIFY_API_VERSION`).
