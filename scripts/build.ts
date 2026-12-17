// Copyright 2026 ItsWempo
//
// This file is part of Wempo's Blog.
//
// Wempo's Blog is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful, but
// WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the
// GNU Affero General Public License along with this program.  If not,
// see <https://www.gnu.org/licenses/>.
// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 ItsWempo

// Turns posts/*.md into a static site in dist/: one page per post (plus its
// raw markdown for agents), the home page, RSS, sitemap, robots, llms.txt and
// the _headers file. Run with `pnpm build`; Node strips the types itself.

import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Marked } from "marked";

export const SITE = {
  url: "https://blog.wempos-forum.com",
  name: "Wempo's Blog",
  tagline: "little notes from the desk behind the forum",
  author: "Wempo",
  forum: "https://wempos-forum.com",
  source: "https://github.com/Wempo-s-Silly-Projects/wempos-blog",
  lang: "en",
} as const;

export interface Post {
  slug: string;
  title: string;
  date: string; // YYYY-MM-DD, from the file name
  summary: string;
  markdown: string;
  html: string;
}

const FILE_NAME = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const marked = new Marked({ gfm: true });

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Front matter is a few `key: value` lines between `---` fences. Values may
// be wrapped in double quotes; nothing nested, so no YAML library needed.
// Returns null for drafts.
export function parsePost(fileName: string, source: string): Post | null {
  const name = FILE_NAME.exec(fileName);
  if (!name) throw new Error(`${fileName}: name it YYYY-MM-DD-some-slug.md`);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`${fileName}: missing --- front matter ---`);
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([a-z]+):\s*(.*)$/.exec(line.trim());
    if (pair) meta[pair[1]] = pair[2].replace(/^"(.*)"$/, "$1");
  }
  if (meta.draft === "true") return null;
  if (!meta.title) throw new Error(`${fileName}: needs a title`);
  const markdown = match[2].trim();
  return {
    slug: name[2],
    date: name[1],
    title: meta.title,
    summary: meta.summary ?? "",
    markdown,
    html: marked.parse(markdown, { async: false }),
  };
}

export function prettyDate(date: string): string {
  return new Date(`${date}T12:00:00Z`)
    .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
    .toLowerCase();
}

const postUrl = (post: Post) => `${SITE.url}/posts/${post.slug}/`;

function page(opts: { title: string; description: string; path: string; body: string; head?: string }): string {
  const fullTitle = opts.title === SITE.name ? SITE.name : `${opts.title} · ${SITE.name}`;
  return `<!doctype html>
<html lang="${SITE.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(fullTitle)}</title>
<meta name="description" content="${escapeHtml(opts.description)}">
<link rel="canonical" href="${SITE.url}${opts.path}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/comic-neue-regular.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/style.css">
<link rel="alternate" type="application/rss+xml" title="${escapeHtml(SITE.name)}" href="/feed.xml">
<meta property="og:site_name" content="${escapeHtml(SITE.name)}">
<meta property="og:title" content="${escapeHtml(opts.title)}">
<meta property="og:description" content="${escapeHtml(opts.description)}">
<meta property="og:url" content="${SITE.url}${opts.path}">
<meta name="theme-color" content="#f7efdc" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131b27" media="(prefers-color-scheme: dark)">
${opts.head ?? ""}</head>
<body>
<a class="skip-link" href="#main">skip to the posts</a>
<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">W</span><span>${escapeHtml(SITE.name)}</span></a>
    <nav aria-label="Blog">
      <a href="/feed.xml">rss</a>
      <a href="${SITE.forum}/">the forum</a>
    </nav>
  </div>
</header>
<main id="main" class="wrap">
${opts.body}
</main>
<footer class="site-footer">
  <div class="wrap">
    <p>made with love + markdown · AGPL-3.0 · <a href="${SITE.source}">source on GitHub</a> · <a href="${SITE.forum}/">back to the forum</a></p>
  </div>
</footer>
</body>
</html>
`;
}

function postCard(post: Post): string {
  return `<article class="card post-card">
  <h2><a href="/posts/${post.slug}/">${escapeHtml(post.title)}</a></h2>
  <p class="meta"><time datetime="${post.date}">${prettyDate(post.date)}</time></p>
  ${post.summary ? `<p>${escapeHtml(post.summary)}</p>` : ""}
</article>`;
}

export function renderHome(posts: Post[]): string {
  const list = posts.length
    ? posts.map(postCard).join("\n")
    : `<article class="card"><p>no posts yet. soon!</p></article>`;
  return page({
    title: SITE.name,
    description: `${SITE.name}: ${SITE.tagline}.`,
    path: "/",
    body: `<section class="intro card">
  <h1>${escapeHtml(SITE.name)}</h1>
  <p>${escapeHtml(SITE.tagline)}</p>
</section>
<section class="post-list" aria-label="Posts">
${list}
</section>`,
  });
}

export function renderPost(post: Post): string {
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: post.title,
    description: post.summary,
    datePublished: post.date,
    url: postUrl(post),
    author: { "@type": "Person", name: SITE.author },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.url },
  }).replaceAll("<", "\\u003c");
  return page({
    title: post.title,
    description: post.summary || post.title,
    path: `/posts/${post.slug}/`,
    head: `<link rel="alternate" type="text/markdown" href="/posts/${post.slug}/index.md">
<meta property="og:type" content="article">
<script type="application/ld+json">${jsonLd}</script>
`,
    body: `<article class="card post">
  <header>
    <h1>${escapeHtml(post.title)}</h1>
    <p class="meta"><time datetime="${post.date}">${prettyDate(post.date)}</time> · by ${escapeHtml(SITE.author)}</p>
  </header>
  <div class="prose">
${post.html}
  </div>
</article>
<p class="back"><a href="/">← all posts</a></p>`,
  });
}

export function renderFeed(posts: Post[]): string {
  const items = posts
    .map(
      (post) => `    <item>
      <title>${escapeHtml(post.title)}</title>
      <link>${postUrl(post)}</link>
      <guid isPermaLink="true">${postUrl(post)}</guid>
      <pubDate>${new Date(`${post.date}T12:00:00Z`).toUTCString()}</pubDate>
      <description>${escapeHtml(post.summary)}</description>
      <content:encoded><![CDATA[${post.html.replaceAll("]]>", "]]]]><![CDATA[>")}]]></content:encoded>
    </item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeHtml(SITE.name)}</title>
    <link>${SITE.url}/</link>
    <description>${escapeHtml(SITE.tagline)}</description>
    <language>${SITE.lang}</language>
    <atom:link href="${SITE.url}/feed.xml" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`;
}

export function renderSitemap(posts: Post[]): string {
  const urls = [`  <url><loc>${SITE.url}/</loc>${posts[0] ? `<lastmod>${posts[0].date}</lastmod>` : ""}</url>`]
    .concat(posts.map((post) => `  <url><loc>${postUrl(post)}</loc><lastmod>${post.date}</lastmod></url>`))
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

export function renderLlms(posts: Post[]): string {
  const list = posts
    .map((post) => `- [${post.title}](${SITE.url}/posts/${post.slug}/index.md): ${post.summary}`)
    .join("\n");
  return `# ${SITE.name}

> ${SITE.tagline}. The blog of Wempo's Forum (${SITE.forum}). Every post is also served as plain markdown at /posts/<slug>/index.md.

## Posts

${list}
`;
}

export const ROBOTS = `# ${SITE.name}: everyone's welcome to read.
# Content signals: https://contentsignals.org/
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

Sitemap: ${SITE.url}/sitemap.xml
`;

// Pages ship zero JavaScript, so the policy can stay this tight.
export const HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Link: </sitemap.xml>; rel="sitemap", </feed.xml>; rel="alternate"; type="application/rss+xml", </llms.txt>; rel="describedby"; type="text/plain"

/fonts/*
  Cache-Control: public, max-age=31536000, immutable
`;

export async function loadPosts(dir: string): Promise<Post[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".md"));
  const posts: Post[] = [];
  for (const name of names) {
    const post = parsePost(name, await readFile(join(dir, name), "utf8"));
    if (post) posts.push(post);
  }
  if (new Set(posts.map((post) => post.slug)).size !== posts.length) throw new Error("two posts share a slug");
  return posts.sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

export async function build(root: string): Promise<number> {
  const out = join(root, "dist");
  const posts = await loadPosts(join(root, "posts"));
  await rm(out, { recursive: true, force: true });
  await cp(join(root, "static"), out, { recursive: true });
  const files: Record<string, string> = {
    "index.html": renderHome(posts),
    "404.html": page({
      title: "page not found",
      description: "this page wandered off.",
      path: "/404",
      body: `<article class="card"><h1>huh, nothing here</h1><p>this page wandered off. <a href="/">head back to the posts</a>?</p></article>`,
    }),
    "feed.xml": renderFeed(posts),
    "sitemap.xml": renderSitemap(posts),
    "robots.txt": ROBOTS,
    "llms.txt": renderLlms(posts),
    _headers: HEADERS,
  };
  for (const post of posts) {
    files[`posts/${post.slug}/index.html`] = renderPost(post);
    files[`posts/${post.slug}/index.md`] = `# ${post.title}\n\n${post.markdown}\n`;
  }
  for (const [path, body] of Object.entries(files)) {
    const target = join(out, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, body);
  }
  return posts.length;
}

if (import.meta.main) {
  const count = await build(join(import.meta.dirname, ".."));
  console.log(`built ${count} post(s) into dist/`);
}
