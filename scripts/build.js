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

// Turns the published posts into a static site in dist/. Posts live only in
// the blog's D1: BLOG_D1=remote reads the real database, BLOG_D1=local the
// copy `pnpm dev` uses.

import { execFileSync } from "node:child_process";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SITE, fingerprint, html, markdownCopy, page, postArticle, prettyDate, raw, renderMarkdown } from "../src/site.js";

const DATABASE = "wempo-blog-data";
const QUERY = "SELECT slug, title, summary, body, published_on FROM posts WHERE status = 'published' AND published_on IS NOT NULL";
const postPath = (post) => `/posts/${post.slug}/`;
const postUrl = (post) => SITE.url + postPath(post);

// ---- pages ----

function homePage(posts) {
  const cards = posts.map((post) => html`<article class="card post-card">
  <h2><a href="${postPath(post)}">${post.title}</a></h2>
  <p class="meta"><time datetime="${post.published_on}">${prettyDate(post.published_on)}</time></p>
  ${post.summary && html`<p>${post.summary}</p>`}
</article>
`);
  return page({
    title: SITE.name,
    description: `${SITE.name}: ${SITE.tagline}.`,
    path: "/",
    body: html`<section class="intro card">
  <h1>${SITE.name}</h1>
  <p>${SITE.tagline}</p>
</section>
<section class="post-list" aria-label="Posts">
${cards.length ? cards : html`<article class="card"><p>no posts yet. soon!</p></article>`}
</section>`,
  });
}

function postPage(post) {
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: post.title,
    description: post.summary,
    datePublished: post.published_on,
    url: postUrl(post),
    author: { "@type": "Person", name: SITE.author },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.url },
  }).replaceAll("<", "\\u003c");
  return page({
    title: post.title,
    description: post.summary || post.title,
    path: postPath(post),
    head: html`<link rel="alternate" type="text/markdown" href="${postPath(post)}index.md">
<meta property="og:type" content="article">
<script type="application/ld+json">${raw(jsonLd)}</script>
`,
    body: html`${postArticle(post)}
<p class="back"><a href="/">← all posts</a></p>`,
  });
}

const notFoundPage = () => page({
  title: "page not found",
  description: "this page wandered off.",
  path: "/404",
  body: html`<article class="card"><h1>huh, nothing here</h1><p>this page wandered off. <a href="/">head back to the posts</a>?</p></article>`,
});

// ---- files for feed readers, search engines and agents ----

function feed(posts) {
  const items = posts.map((post) => html`    <item>
      <title>${post.title}</title>
      <link>${postUrl(post)}</link>
      <guid isPermaLink="true">${postUrl(post)}</guid>
      <pubDate>${new Date(`${post.published_on}T12:00:00Z`).toUTCString()}</pubDate>
      <description>${post.summary}</description>
      <content:encoded><![CDATA[${raw(renderMarkdown(post.body).text.replaceAll("]]>", "]]]]><![CDATA[>"))}]]></content:encoded>
    </item>
`);
  return html`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${SITE.name}</title>
    <link>${SITE.url}/</link>
    <description>${SITE.tagline}</description>
    <language>${SITE.lang}</language>
    <atom:link href="${SITE.url}/feed.xml" rel="self" type="application/rss+xml"/>
${items}  </channel>
</rss>
`.text;
}

function sitemap(posts) {
  const urls = posts.map((post) => html`  <url><loc>${postUrl(post)}</loc><lastmod>${post.published_on}</lastmod></url>
`);
  return html`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE.url}/</loc>${posts[0] && html`<lastmod>${posts[0].published_on}</lastmod>`}</url>
${urls}</urlset>
`.text;
}

const llms = (posts) => `# ${SITE.name}

> ${SITE.tagline}. The blog of Wempo's Forum (${SITE.forum}). Every post is also served as plain markdown at /posts/<slug>/index.md.

## Posts

${posts.map((post) => `- [${post.title}](${postUrl(post)}index.md): ${post.summary}`).join("\n")}
`;

const ROBOTS = `# ${SITE.name}: everyone's welcome to read.
# Content signals: https://contentsignals.org/
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /
Disallow: /admin

Sitemap: ${SITE.url}/sitemap.xml
`;

// Pages ship zero JavaScript, so the policy can stay this tight. (/admin
// comes from the Worker, which sets its own headers.)
const HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Link: </sitemap.xml>; rel="sitemap", </feed.xml>; rel="alternate"; type="application/rss+xml", </llms.txt>; rel="describedby"; type="text/plain"

/fonts/*
  Cache-Control: public, max-age=31536000, immutable
`;

// ---- the build ----

// Cloudflare sets WORKERS_CI on its build machines. A build there is the live
// site, so it has to read the real posts.
export function checkMode({ BLOG_D1: mode, WORKERS_CI: isLiveBuild }) {
  if (mode !== "remote" && mode !== "local") throw new Error('posts live in D1: set BLOG_D1 to "remote" or "local"');
  if (isLiveBuild && mode === "local") {
    throw new Error("this would put practice posts on the live site. leave the build command empty and set the deploy command to: pnpm run deploy");
  }
}

// wrangler reads D1 for us (in Workers Builds the build token signs in).
function readPosts(mode) {
  const output = execFileSync(
    "pnpm",
    ["exec", "wrangler", "d1", "execute", DATABASE, `--${mode}`, "--json", "--command", QUERY],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const posts = JSON.parse(output)?.[0]?.results;
  if (!Array.isArray(posts)) throw new Error("couldn't read the posts from D1");
  // Nothing at all is far likelier a hiccup than every post being
  // unpublished, so an empty blog never ships.
  if (mode === "remote" && posts.length === 0) throw new Error("D1 returned no published posts; not shipping an empty blog");
  return posts;
}

// Every file the build makes, as path → text. Newest post first.
export async function siteFiles(unsorted) {
  const posts = unsorted.toSorted((a, b) => b.published_on.localeCompare(a.published_on) || a.slug.localeCompare(b.slug));
  const live = await Promise.all(posts.map(async (post) => [post.slug, await fingerprint(post)]));
  return {
    "index.html": homePage(posts),
    "404.html": notFoundPage(),
    "feed.xml": feed(posts),
    "sitemap.xml": sitemap(posts),
    "robots.txt": ROBOTS,
    "llms.txt": llms(posts),
    "live.json": `${JSON.stringify(Object.fromEntries(live))}\n`,
    _headers: HEADERS,
    ...Object.fromEntries(posts.flatMap((post) => [
      [`posts/${post.slug}/index.html`, postPage(post)],
      [`posts/${post.slug}/index.md`, markdownCopy(post)],
    ])),
  };
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const out = join(root, "dist");
  checkMode(process.env);
  const posts = readPosts(process.env.BLOG_D1);
  const files = await siteFiles(posts);
  await rm(out, { recursive: true, force: true });
  await cp(join(root, "static"), out, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await writeFile(join(out, path), text);
  }
  console.log(`built ${posts.length} post(s) into dist/`);
}
