<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog

little notes from the desk behind [Wempo's Forum](https://wempos-forum.com/), live at
**https://blog.wempos-forum.com**.

It's a static site: markdown posts in `posts/`, turned into HTML by a small
TypeScript build script, served by a Cloudflare Worker that only serves files
(Free plan, no Worker code runs, zero JavaScript in the pages).

## write a post

1. Add `posts/YYYY-MM-DD-your-slug.md`:

   ```markdown
   ---
   title: "your title"
   summary: "one line for the post list, RSS and search results"
   ---
   the post, in markdown.
   ```

   Add `draft: true` to keep it out of the build.
2. `pnpm build` (or `pnpm dev` for a local preview at http://localhost:8787).
3. Push to `main`. Cloudflare Workers Builds runs `pnpm run deploy` and the post is live.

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
