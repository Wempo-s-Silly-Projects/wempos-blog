<!-- SPDX-FileCopyrightText: 2026 ItsWempo -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Wempo's Blog

little notes from the desk behind [Wempo's Forum](https://wempos-forum.com/), live at
**https://blog.wempos-forum.com**.

It's a static site in plain JavaScript. Posts are markdown in the blog's own D1
database (`wempo-blog-data`), a small script turns them into HTML, and
Cloudflare serves the files (Free plan, no scripts in the pages). Worker code
only runs for `/admin`, so reading the blog costs no Worker requests.

## write a post

Sign in at **https://blog.wempos-forum.com/admin**. Write in markdown, then:

- **preview** shows the real page and saves nothing
- **save draft** keeps it private
- **publish** puts it live, after a rebuild that takes about a minute

The list says whether each post is live yet. If a rebuild didn't start, press
**rebuild the site**. Raw HTML in a post is shown as text.

## set up the sign-in (once)

The blog has its own username and password for one writer. Two secrets have to
be on the Worker first. Each command asks for the value, so it never ends up in
your shell history:

```sh
pnpm exec wrangler secret put PASSWORD_PEPPER   # long and random; keep it, passwords stop working without it
pnpm exec wrangler secret put SETUP_SECRET      # the setup code: long and random too
```

Then open `/admin/setup`, type the setup code, and pick a username and
password. Turn on 2FA from the editor and save the recovery codes.

A setup code works once. **Forgot the password or lost the phone?** Put a new
`SETUP_SECRET` in and open `/admin/setup` again: it makes a new password, turns
2FA off and signs everyone out. Posts aren't touched.

`DEPLOY_HOOK_URL` is the third secret: the Workers Builds deploy hook that
publishing calls.

## what's in here

| file | does |
| --- | --- |
| `src/site.js` | the page layout, escaping and markdown |
| `src/worker.js` | `/admin`: the post list and the editor |
| `src/signin.js` | the sign-in, setup and 2FA |
| `src/crypto.js` | passwords, 2FA codes and recovery codes |
| `src/http.js` | small request and response helpers |
| `scripts/build.js` | reads the posts and writes `dist/` |
| `migrations/` | the database |

## what the build makes

- `/` post cards, newest first, and `/posts/<slug>/` for each post
- `/feed.xml` (RSS 2.0, full posts), `/sitemap.xml`, `/robots.txt` (with Content Signals)
- for agents: `/llms.txt` and `/posts/<slug>/index.md` (the raw markdown)
- `/live.json`: a fingerprint of every live post, so the editor knows what's live
- `_headers`: a strict CSP (`default-src 'none'`), since the pages ship no scripts

## commands

pnpm only (never npm/npx).

| command | does |
| --- | --- |
| `pnpm build` | build `dist/` from the local database |
| `pnpm dev` | build + local preview; put made-up secrets in `.dev.vars` first |
| `pnpm check` | syntax check + tests |
| `pnpm run deploy` | apply migrations, build from the real database, ship |

**Workers Builds runs `pnpm run deploy` on every push to `development`**, so a
merge there is live a minute later. It refuses to ship if the database comes
back with no posts. In the Worker's build settings the build command stays
empty, the deploy command is `pnpm run deploy`, and the deploy hook points at
`development`; any other build there stops instead of shipping practice posts.

## licence

AGPL-3.0-or-later (`LICENSE.txt`). Comic Neue is OFL-1.1 (`LICENSES/OFL-1.1.txt`).
