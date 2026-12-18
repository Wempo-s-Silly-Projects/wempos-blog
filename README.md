<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog

little notes from the desk behind [Wempo's Forum](https://wempos-forum.com/), live at
**https://blog.wempos-forum.com**.

It's a static site: markdown posts that live in the blog's own D1
(`wempo-blog-data`, the only place posts are kept), turned into HTML by a small TypeScript build script and served as static
files (Free plan, zero JavaScript in the pages). Worker code only runs for
`/` (the sign-in ticket) and `/admin`, so reading the blog costs no Worker
requests.

## write a post in the browser (employees)

Sign in at **https://blog.wempos-forum.com/admin** with Wempo Accounts (owner
or admin only). Write in markdown, hit **preview** to see the real page,
**save draft** to keep it private, **publish** to put it live. Publishing
asks Workers Builds to rebuild the site (about a minute); the list shows
whether each post is live yet, and offers a retry if a rebuild didn't go out.
These posts live in the blog's D1 (`wempo-blog-data`); raw HTML in them is
shown as text.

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
