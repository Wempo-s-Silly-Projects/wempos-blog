<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog: rules for AI agents

- **Plain JavaScript only.** No TypeScript, no bundler, no framework. The
  layout in README.md is the layout.
- pnpm/pnpx only, never npm/npx. Ship only with `pnpm run deploy`.
- **`development` is the LIVE blog.** Every push or merge to it ships by itself
  and applies new migrations to the real database, so it needs Wempo's OK in
  his own words. Work in a draft pull request until then.
- Free plan only: NO Workers Paid, ever. Worker code runs for `/admin*` and
  nothing else (`run_worker_first`), so page views never count against the
  account's daily Worker request cap, which the forum shares.
- The blog has its own sign-in (`src/signin.js`, one writer). It doesn't use
  Wempo Accounts or any other site. A change there gets a second review.
- Secrets (PASSWORD_PEPPER, SETUP_SECRET, DEPLOY_HOOK_URL) go in with
  `wrangler secret put` only. Never print or commit them, `.dev.vars` or `.env`.
- No JavaScript in the pages and no `innerHTML`; the CSP is `default-src 'none'`.
  Build pages with the `html` template in `src/site.js`: it escapes everything.
- Everything is AGPL-3.0-or-later. Every `.js` file starts with
  `scripts/header.txt`, `.css` has the same in `/* */`. Third-party code must be
  AGPL-compatible.
- Posts live only in D1 (`wempo-blog-data`, table `posts`), written in
  `/admin`. Stay on D1 (Wempo, 12-18): no repo post files, no other database.
  Write them in Wempo's voice: casual, warm, lowercase where it fits.
- Done means `pnpm check` passes. For a change people can see, also run
  `pnpm dev` and click through it in Firefox or Chromium.
