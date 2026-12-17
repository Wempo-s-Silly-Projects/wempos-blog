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

// Turns the posts into a static site in dist/: one page per post (plus its
// raw markdown for agents), the home page, RSS, sitemap, robots, llms.txt and
// the _headers file. Posts come from posts/*.md in the repo and, when
// BLOG_D1 is "remote" or "local", from the published rows of the blog's D1
// (written in /admin). Run with `pnpm build`; Node strips the types itself.

import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SITE, escapeHtml, markdownCopy, page, postArticle, prettyDate, renderMarkdown } from "../src/html.ts";

export { SITE, escapeHtml, prettyDate };

export interface Post {
  slug: string;
  title: string;
  date: string; // YYYY-MM-DD
  summary: string;
  markdown: string;
  html: string;
}

export const D1_DATABASE = "wempo-blog-data";
const FILE_NAME = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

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
  return { slug: name[2], date: name[1], title: meta.title, summary: meta.summary ?? "", markdown, html: renderMarkdown(markdown) };
}

export interface D1PostRow {
  slug: string;
  title: string;
  summary: string;
  body: string;
  published_on: string;
}

export function postFromRow(row: D1PostRow): Post {
  return {
    slug: row.slug,
    title: row.title,
    date: row.published_on,
    summary: row.summary,
    markdown: row.body,
    html: renderMarkdown(row.body),
  };
}

// Reads the published posts out of D1 with wrangler (in Workers Builds the
// build token signs in). `local` reads wrangler dev's local copy instead.
export function loadD1Posts(mode: string | undefined): Post[] {
  if (mode !== "remote" && mode !== "local") return [];
  const output = execFileSync(
    "pnpm",
    [
      "exec", "wrangler", "d1", "execute", D1_DATABASE, `--${mode}`, "--json", "--command",
      "SELECT slug, title, summary, body, published_on FROM posts WHERE status = 'published' AND published_on IS NOT NULL",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const parsed: unknown = JSON.parse(output);
  const rows = Array.isArray(parsed) ? (parsed[0] as { results?: D1PostRow[] })?.results : undefined;
  if (!Array.isArray(rows)) throw new Error("couldn't read posts from D1");
  return rows.map(postFromRow);
}

const postUrl = (post: Post) => `${SITE.url}/posts/${post.slug}/`;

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
    body: `${postArticle(post)}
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
Disallow: /admin

Sitemap: ${SITE.url}/sitemap.xml
`;

// Pages ship zero JavaScript, so the policy can stay this tight. (/admin
// pages come from the Worker, which sets its own headers.)
export const HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Link: </sitemap.xml>; rel="sitemap", </feed.xml>; rel="alternate"; type="application/rss+xml", </llms.txt>; rel="describedby"; type="text/plain"

/fonts/*
  Cache-Control: public, max-age=31536000, immutable
`;

export async function loadRepoPosts(dir: string): Promise<Post[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".md"));
  const posts: Post[] = [];
  for (const name of names) {
    const post = parsePost(name, await readFile(join(dir, name), "utf8"));
    if (post) posts.push(post);
  }
  return posts;
}

// Newest first. Two posts with one slug would overwrite each other, so
// that stops the build instead.
export function mergePosts(...groups: Post[][]): Post[] {
  const posts = groups.flat();
  const seen = new Set<string>();
  for (const post of posts) {
    if (seen.has(post.slug)) throw new Error(`two posts share the slug "${post.slug}"`);
    seen.add(post.slug);
  }
  return posts.sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

export async function build(root: string, d1Mode?: string): Promise<number> {
  const out = join(root, "dist");
  const posts = mergePosts(await loadRepoPosts(join(root, "posts")), loadD1Posts(d1Mode));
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
    files[`posts/${post.slug}/index.md`] = markdownCopy(post);
  }
  for (const [path, body] of Object.entries(files)) {
    const target = join(out, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, body);
  }
  return posts.length;
}

if (import.meta.main) {
  const count = await build(join(import.meta.dirname, ".."), process.env.BLOG_D1);
  console.log(`built ${count} post(s) into dist/`);
}
