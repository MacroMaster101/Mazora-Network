# 🛠️ Mazora Network maintainer guide

This document explains the current project architecture and the operational details that are easy to miss when working only from individual components.

## 🧩 Rendering model

The site uses the Next.js App Router. Public pages are primarily Server Components; interactive controls such as the theme switcher, mobile drawer, copy buttons, galleries, forms, and scroll-aware header are Client Components.

Development output uses `.next-dev`; optimized builds use `.next`. Keeping the directories separate prevents an active development server from losing its manifests when a production build runs. Both generated directories are excluded from Git and ESLint.

Detail routes (`store/[slug]`, `news/[slug]`, `game-modes/[slug]`, `players/[username]`, `events/[slug]`) declare `export const dynamic = "force-dynamic"` and no longer use `generateStaticParams`. Prerendering them was actively wrong here: their content lives in the database, so a product or article added through the admin only appeared after a rebuild, and `notFound()` returned HTTP 200 with the 404 body — a soft 404 that search engines index as a real page. Because these pages already render in tens of milliseconds, per-request rendering costs little and keeps them correct and current.

The homepage is intentionally compact:

1. Full-height Minecraft hero with Java and Discord live status
2. Latest news board
3. Network summary and connection actions
4. Responsive site footer

The background continues from the hero through the content and footer. Section borders are avoided so the page reads as one continuous Minecraft world.

## 🌓 Theme behavior

Theme state is managed by the providers and controls in `src/components/theme`. Semantic color variables are defined in `src/styles/globals.css` and mapped into Tailwind in `tailwind.config.ts`.

Light and dark modes share the same background artwork. On a first visit, the no-flash boot script follows the device preference; after the visitor chooses light or dark, that explicit choice is stored locally. The two visible choices keep desktop and mobile controls consistent. Themes change component surfaces, borders, text, and contrast rather than replacing the world image. Always preview both themes because translucent cards inherit significant color from the background.

## 🎨 Stylesheet architecture

`globals.css` is imported by the root layout, so **every byte in it is render-blocking on every route**. It holds design tokens, the shell, and rules that are genuinely reachable everywhere — including the auth modal and the cart drawer, both of which mount in the root providers and can therefore appear on any page.

Everything else lives in a sheet imported by the page that renders it:

| Sheet | Imported by |
|---|---|
| `store-pages.css`, `store-header.css` | `/store`, `/store/[slug]` |
| `vote-pages.css`, `vote.css` | `/vote` |
| `news-pages.css`, `newsroom-*.css`, `news-article.css` | `/news`, `/news/[slug]` |
| `store-vote-responsive.css` | `/store`, `/store/[slug]`, `/vote` |
| `dashboard-panels.css` | `/dashboard`, `/admin` |
| `admin-store.css` | `/admin/store/*`, `/admin/game-modes` |

Two invariants hold when moving rules between these files:

1. **Do not split a selector across files.** A route sheet loads *after* `globals.css`, so if the same selector is written in both, the extracted copy now wins where the global one used to. Move every rule for a selector together, or leave them all behind.
2. **Preserve import order.** Each page imports its sheets in the order those rules originally cascaded, and the imports carry comments saying so. Reordering them silently changes which declaration wins.

A useful check after any split: concatenate the sheets a route loads, in load order, before and after the change, and confirm the sequence of rules is unchanged apart from intended removals.

## 🎬 Animation

There is no JavaScript animation library. Scroll reveals are an IntersectionObserver in `components/shared/reveal.tsx` toggling `data-reveal`, with the transition in the `[data-reveal]` rules. The cart drawer's open/close is `.cart-drawer-layer[data-open]`, with `CLOSE_MS` in `cart-drawer.tsx` holding the unmount until the slide-out finishes — that pairing replaces what `AnimatePresence` used to do, so the two values must stay in step.

Reduced motion is handled per-transition in CSS: drop the transform, keep the opacity cross-fade. There is no global motion provider to rely on any more, so a new animation must handle `prefers-reduced-motion` itself.

## 🖼️ Images

Only the LCP element should carry `priority`. It emits a `<link rel="preload">` into `<head>`, and preloads are consumed in document order — so a full-viewport `priority` image that renders earlier in the tree than the hero (the first-load splash, for instance) will beat the real LCP element to the network. The hero additionally sets `fetchPriority="high"`, because `priority` alone does not put that attribute on the `<img>`.

Art referenced from CSS `background-image` never touches `next/image`: no resizing, no format conversion, no lazy loading. Pre-size and pre-compress those files.

Remote images are only handed to `next/image` when `isOptimisableImage` (in `src/lib/image-hosts.ts`) approves the host, because several image URLs are snapshots of whatever a profile pointed at when a record was written. An unconfigured host passed to `<Image>` throws, so the `<img>` fallback is load-bearing. Keep that allowlist in step with `images.remotePatterns` in `next.config.ts`.

## 🧭 Header behavior

Desktop navigation is centered, with the logo on the left and theme/account actions on the right. It has no full-width glass card or persistent background.

`src/components/layout/scroll-header.tsx` controls visibility:

- visible at the top of the page;
- hidden while scrolling down;
- held hidden over the middle of the homepage hero to prevent collisions with hero content;
- restored after an intentional upward scroll below the hero;
- quicker to restore on mobile than desktop.

The mobile header contains a cropped logo and menu button. The logo crop compensates for transparent space inside the source PNG; do not replace its CSS sizing with ordinary full-image scaling without checking a 390 px viewport.

The drawer starts with all dropdown groups collapsed. Its backdrop is not an accessible button; the explicit close button is the single reliable close target for keyboard and automated interaction.

## 🧭 First-visit guides

Two short tours share one shell: `GuideDialog`, `GuidePausePill`, `guideStorage()` and the `useGuide` hook in `src/components/shared/guide-dialog.tsx`. Both are portal-rendered dialogs with a focus trap, Esc to close, arrow-key navigation between slides, and a scroll lock.

**Site guide** (`src/components/shared/site-guide.tsx`, `src/lib/site-guide.ts`) is five slides — welcome, set Minecraft IGN, link Discord, join the server (Java and Bedrock addresses), find your way around — shown to every signed-in member. It opens once per account, timed to appear after the splash screen and any unanswered cookie banner so a newcomer is never shown three things at once, and it skips itself if an error state is on screen. Seen state lives in `profiles.site_guide_seen_at` (migration 068); the read in `src/lib/data/site-guide.ts` fails closed, so a query error answers "already seen" rather than risk showing the tour to everyone. The account menu's "Site guide" item (desktop dropdown and mobile drawer) reopens it any time.

**Staff guide** (`src/components/admin/staff-guide.tsx`, `src/lib/staff-guide.ts`) is four slides built from `visibleAdminNav`, so it lists exactly the boards the viewer can open today — rank plus any custom role or Permissions grant. The first `/admin` visit shows the full tour; later, when a promotion, a new custom role, or a new grant adds boards, the next visit shows a single "New for you" slide listing only the boards gained, and losing access shows nothing. State is `profiles.staff_guide_boards` (migration 069, `text[]`), recomputed server-side by `markStaffGuideSeen` from the viewer's current rank and grants rather than trusting anything the client sends. Every board in `src/lib/admin-nav.ts` needs a one-line entry in `ADMIN_BOARD_DESCRIPTIONS` — a test fails if one is missing. The account menu shows "Staff guide" only inside `/admin`.

**Pausing.** Closing a guide mid-tour, or following a link inside a slide (Set my IGN, Link Discord, a staff board), pauses it rather than ending it: `src/lib/guide-pause.ts` remembers the slide per account and per guide in `localStorage`, a small compass "Continue" pill appears on every page (bottom-left for the site guide, bottom-right in `/admin`, since the sidebar owns the left edge there), and resuming reopens that slide. Only Skip tour, Finish, or closing on the last slide actually ends a tour.

## 🔑 Password reset and secure password change

Finishing a password reset used to only need an ordinary Supabase session, and the emailed code was just what started one — so a stolen or unattended session could call the same server action and set a new password without ever knowing the current one. `finishPasswordResetAction` now additionally requires a signed, httpOnly `mz_pw_reset` cookie (`src/lib/auth/reset-grant.ts`, `src/lib/auth/reset-grant-core.ts`), issued only immediately after `verifyOtp({ type: "recovery" })` succeeds for the emailed 6-digit code or reset link. The grant is an HMAC over the user id and session id, keyed from `SUPABASE_SERVICE_ROLE_KEY`, expires after 15 minutes, and is checked against the current session's own claims, so copying it into another session — or keeping it after signing in again — never verifies. Without `SUPABASE_SERVICE_ROLE_KEY` the grant cannot be issued and the reset fails outright rather than silently falling back to the old behavior.

Production also has Supabase's "Secure password change" turned on, which refuses `updateUser({ password })` from a session older than 24 hours until the caller proves they still control the email address via a `reauthenticate()` code. `src/lib/auth/password-reauth.ts` classifies Supabase's error codes, and `updatePasswordAction` together with `AccountSecurity` (`src/components/dashboard/account-security.tsx`) turn that into an inline "enter the code we emailed you" step instead of a dead end.

## ⛏️ Live Minecraft status

`src/lib/data/status.ts` fetches Minecraft server data on the server and normalizes common status API shapes. The default endpoint is:

```text
https://api.mcsrvstat.us/3/mc.example.com
```

Set `MINECRAFT_STATUS_API_URL` to use a custom proxy or plugin API. Successful responses are cached for 15 seconds. The default integration falls back to mcstatus.io, keeps a last-known live result through transient failures, and retries stale/failure states quickly rather than inventing counts. Bedrock is checked separately, by its own address and port, and shows as unknown when neither provider can say.

The standalone Discord presence worker exposes a health endpoint configured by `DISCORD_PRESENCE_HEALTH_URL`. Normal site requests and `/api/status` schedule a non-blocking, process-throttled health request after the response. Because the worker itself reads `/api/status`, the two services maintain a lightweight keep-awake loop while Render is running; real site traffic and the external monitor provide recovery signals after a restart or cold stop.

The `/api/status` route exposes the normalized site status for same-origin clients.

## 💬 Live Discord counts

`src/lib/data/discord.ts` extracts the invite code from `site.discord` and requests Discord's invite endpoint with `with_counts=true`. It returns approximate member and presence counts and caches successful responses for 15 seconds.

The default invite is:

```text
https://discord.gg/your-invite-code
```

Set `NEXT_PUBLIC_DISCORD_INVITE_URL` only when the official invite changes. Invalid invites fail safely and show a join action without invented numbers.

## 🗄️ Data repositories

UI routes should not import the database driver directly. Read through `src/lib/data` and write through validated server actions in `src/lib/actions`.

`getDb()` returns:

- a Drizzle instance over the Supabase Postgres database when `DATABASE_URL` exists;
- `null` in zero-config mode, in which repositories return empty results and pages render
  their empty states.

Support submissions require a session, and persistence requires a configured database. Production authentication uses Supabase SSR cookies and the PKCE callback flow when the Supabase variables are configured. Email/password, Google, and Discord paths are implemented; provider credentials and callback allow lists still need to be configured in Supabase before deployment. `AUTH_DEMO_MODE` is strictly for local UI previews and must remain disabled in production.

## 🧬 Database changes

Change the schema in `src/lib/db/schema.ts`, then run:

```bash
npm run db:generate
npm run typecheck
```

`db:generate` writes to `drizzle/generated/` (git-ignored), never to
`supabase/migrations`: that folder has no Drizzle journal, so Drizzle would treat the
whole schema as new and write a migration that recreates every table. Read the
generated SQL, copy only the statements for your change into the next numbered file
in `supabase/migrations` (for example `083_<name>.sql`), make them idempotent, then
apply it with `supabase db push`.

`npm run db:push` no longer exists. The Drizzle schema mirrors the
application-owned tables, columns, checks, foreign keys, and indexes after migration 029,
but it intentionally does not replace migration-only RLS policies, functions, triggers,
storage policies, or relationships into Supabase's `auth` schema. Use `supabase db push`
(migrations) or `npm run db:apply -- <file.sql>` instead of direct schema pushing.

Hand-written SQL (RLS policies, functions, triggers) lives in `supabase/migrations` using
the Supabase CLI's `<timestamp>_name.sql` naming. Create one with `supabase migration new
<name>` and apply it with `supabase db push`. Write migrations idempotently — `add column
if not exists`, `drop policy if exists` before `create policy`, `create or replace
function` — so re-running one is a safe no-op.

`npm run db:apply -- <file.sql>` applies a single file straight through `DATABASE_URL`.
It is a fallback for when the CLI is unavailable and does not record the migration in
Supabase's history.

Content seeds: `npm run db:seed:store` (storefront catalogue) and `npm run db:seed:rules`
(community rulebook). Re-running the rules seed replaces the rules inside the baseline
categories, overwriting edits made in `/admin/rules`; categories you created yourself are
left alone.

## ✅ Quality gates

Every completed change should pass:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

For visual changes, also test:

- desktop at approximately 1440 × 900;
- mobile at approximately 390 × 844;
- light and dark themes;
- initial page load and upward/downward navigation behavior;
- mobile drawer open, dropdown, theme switch, and close interactions;
- the entire page through the legal footer row;
- horizontal overflow and browser console errors.

## 🎬 Discount codes

User-facing copy calls these **discount codes**. The internal identifiers are still
`creatorCode` / `creator_codes`: renaming those columns would mean a migration against
live order history for no visible gain.

The `code_type` field separates creator attribution from staff-run event and
promotional campaigns. Creator codes may carry Discord and social details; event
codes deliberately omit them. Both take a percentage off a **hand-picked** set of
products. Eligibility is per-code and explicit, so adding a new product never
silently starts discounting it. The percentage stacks on top of `salePrice` when
one is set, and is capped at 90% so an order can never reach zero.

`src/lib/store-discount.ts` holds the only implementation of the arithmetic. It is
pure — no database, no session — and both the checkout preview and the order
submission call it, so the quoted total and the recorded total cannot drift apart.
It works in integer cents and rounds half-up **per line**, so the per-line discounts
a buyer sees always sum to the order discount.

The discount is always computed server-side. The browser sends a code string and
cart slugs; every price, the percentage and the eligibility list are read from the
database. `submitStoreRequest` re-resolves the code from scratch and **refuses the
order** if it stopped being valid since the preview, rather than silently charging
full price after quoting a discount.

The `/admin/store/creator-codes` hub routes administrators to separate Creator
codes and Event codes managers. Deleting a code leaves past orders
intact: `orders.creator_code_id` goes null while the `creator_code` text snapshot
and the recorded discount remain.

### ⚠️ The `Order total` field name is load-bearing

`src/app/api/discord/interactions/route.ts` receives no order data. It reads it back
out of the staff order embed **by exact field name**:

```ts
fieldValue(orderEmbed, "Order total")    // → ticket embed, buyer DM, announcement
fieldValue(orderEmbed, "Items")
fieldValue(orderEmbed, "Minecraft username")
discountCodeField(orderEmbed)            // accepts "Discount code" and older "Creator code"
```

Renaming any of those fields in `src/lib/actions/store.ts` — or splitting
`Order total` into a subtotal/discount block — silently blanks that value on the
ticket, the buyer's DM and the public purchase announcement. Nothing throws; an em
dash just appears where the price belongs. `Order total` must stay a single clean
money string carrying the **final payable amount**, with the breakdown in the
separate `Discount code` field.

A store order renders on seven surfaces, and all seven show the discounted figure:
the staff order message, the Discord ticket embed, the buyer DM, the purchase
announcement, the ticket-close archive, the buyer's purchase history, and the admin
order list. The last three all render the shared `StoreOrder` type from
`src/lib/order-status.ts`.

Cart line prices are snapshotted into `localStorage` when an item is added, so they
go stale if a product is repriced. Once a code is applied, the drawer displays the
**preview action's** subtotal and total rather than the client-side figures — mixing
a stale client subtotal with a server-computed discount shows a wrong total.

## 🧹 Repository hygiene

Generated directories (`.next`, `.next-dev`, and `node_modules`), `*.log`, `*.tsbuildinfo`, and local environment files are ignored and should never be reviewed as source changes. Before removing a source file or image, verify references in TypeScript, CSS, metadata, and Markdown. Keep the lockfile committed and use `npm ci` for reproducible installs.

If a development cache produces route-type errors after route groups or slots change, stop duplicate dev servers, remove `.next-dev`, and rerun `npm run typecheck`. Do not commit a generated cache as a workaround.

## 🔒 Dependency security

Run `npm audit --audit-level=moderate` for the complete dependency tree and `npm audit --omit=dev --audit-level=high` for production-only risk. As of 2026-09-24, both the production-only audit and the complete tree report zero vulnerabilities (the earlier moderate development-only findings through `drizzle-kit -> @esbuild-kit/* -> esbuild` no longer appear). Review automated upgrades deliberately; never use `npm audit fix --force` without checking framework and Drizzle compatibility.

Next.js may print an Edge-runtime compatibility warning from `@supabase/supabase-js` while bundling the session-refresh middleware. The optimized build still succeeds. Do not silence it by forcing middleware to the Node.js runtime: with the current broad matcher, that makes public routes dynamic. Recheck the warning after Supabase or Next.js upgrades.

## 🚀 Deployment checklist

1. Run all quality gates.
2. Set the canonical HTTPS site URL.
3. Configure Postgres and apply reviewed migrations.
4. Configure Supabase Auth, provider credentials, callback URLs, and production session policies.
5. Set server-only secrets in the host environment.
6. Confirm the Java status endpoint and Discord invite from the deployed server.
7. Replace placeholder social links.
8. Test both themes and mobile/desktop layouts on the deployed URL.
9. Set the Discord order variables in the host environment and point the Interactions Endpoint URL at the deployed domain. Discord verifies the endpoint when you save it, and button clicks never reach a local dev server, so order tickets only work once this is done from production.
10. Grant the bot role View Channels, Manage Channels, Send Messages and Read Message History on the ticket category, plus View Channel, Send Messages, Embed Links and Attach Files in the closed-tickets archive channel. Without archive access, closing safely keeps the live ticket.
11. Keep card payment actions disabled until a real provider and server-side verification are implemented. The manual Discord order flow is live and takes no payment on the site.
