<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog

little notes from the desk behind [Wempo's Forum](https://wempos-forum.com/), live at
**https://blog.wempos-forum.com**.

It's a static site: markdown posts that live in the blog's own D1
(`wempo-blog-data`, the only place posts are kept), turned into HTML by a small TypeScript build script and served as static
files (Free plan, zero JavaScript in the pages). Worker code only runs for
`/admin`, so reading the blog costs no Worker requests.

## write a post in the browser

Sign in at **https://blog.wempos-forum.com/admin** with the blog's own
username and password (one writer; it isn't your forum account). Write in markdown, hit **preview** to see the real page,
**save draft** to keep it private, **publish** to put it live. Publishing
asks Workers Builds to rebuild the site (about a minute); the list shows
whether each post is live yet, and offers a retry if a rebuild didn't go out.
These posts live in the blog's D1 (`wempo-blog-data`); raw HTML in them is
shown as text.

## set up sign-in, or get back in

1. Put two secrets on the Worker with `pnpm wrangler secret put <NAME>`, each
   32 or more random characters: `PASSWORD_PEPPER` (once, then never change
   it) and `SETUP_SECRET` (the setup code).
2. Open `/admin/setup`, type the code, and pick a username and password.

A setup code works once. Forgot the password? Put a **new** `SETUP_SECRET` on
the Worker and do step 2 again: that sets a new password, turns 2FA off and
signs out everywhere. Posts aren't touched.

**2FA** is optional: hit **2FA** in the editor, scan the QR code with an
authenticator app and save the 10 recovery codes (each works once). The app's
seed is stored encrypted, with a key made from `PASSWORD_PEPPER`.

## where posts live

Every post is a row in D1's `posts` table; there's no `posts/` folder any
more. The two posts that started in the repo were moved in by
`migrations/0002_import_repo_posts.sql`, keeping their dates and links.
Write and edit posts in `/admin`. `pnpm build` and `pnpm dev` read the local
D1 copy (empty until you add posts there); `pnpm run deploy` reads the real
one and refuses to ship if it comes back empty.

## what the build makes

- `/` post cards, newest first, and `/posts/<slug>/` for each post
- `/feed.xml` (RSS 2.0, full post content), `/sitemap.xml`, `/robots.txt` (with Content Signals)
- for agents: `/llms.txt` and `/posts/<slug>/index.md` (the raw markdown), plus a `Link` header pointing at them
- `_headers`: a strict CSP (`default-src 'none'`), since the pages ship no scripts

## commands

pnpm only (never npm/npx).

| command | does |
| --- | --- |
| `pnpm build` | build `dist/` |
| `pnpm dev` | build + local preview |
| `pnpm check` | type check + tests |
| `pnpm run deploy` | build + ship (Workers Builds runs it on every push to `main`) |

## licence

AGPL-3.0-or-later (`LICENSE.txt`). Comic Neue is OFL-1.1 (`LICENSES/OFL-1.1.txt`).
