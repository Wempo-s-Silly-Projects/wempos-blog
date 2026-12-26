<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog: rules for AI agents

- pnpm/pnpx only, never npm/npx. Ship only with `pnpm run deploy`.
- Free plan only: NO Workers Paid, ever. Keep the Worker assets-only (no `main`,
  no `run_worker_first` beyond `/admin*`) so page views never count
  against the account's daily Worker request cap, which the forum shares.
- The blog has its own sign-in (`sign_in` table, one writer). PASSWORD_PEPPER
  and SETUP_SECRET go in with `wrangler secret put`: never print them, and never
  change the pepper.
- A push to `development` deploys LIVE and applies new migrations.
- No client JavaScript and no `innerHTML`; the CSP in `scripts/build.ts` is `default-src 'none'`.
- Everything is AGPL-3.0-or-later; `.ts`/`.css` files carry the licence header
  and SPDX lines. Third-party code must be AGPL-compatible.
- Posts live only in D1 (`wempo-blog-data`, table `posts`), written in
  `/admin`. Stay on D1 (Wempo, 12-18): no repo post files, no other database.
  Write them in Wempo's voice: casual, warm, lowercase where it fits.
- Never commit `.dev.vars`, `.env` or secrets.
- Run `pnpm check` before pushing.
