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

// The page shell and markdown renderer shared by the static build
// (scripts/build.ts) and the Worker's /admin pages, so a preview looks
// exactly like the published post.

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

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Raw HTML inside a post is shown as text, never run: posts are markdown
// only. Links keep to http(s), mailto and same-site paths.
const SAFE_HREF = /^(https?:|mailto:|\/|#)/i;
const marked = new Marked({
  gfm: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!SAFE_HREF.test(href)) return label;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(href)}"${titleAttr}>${label}</a>`;
    },
    image({ href, title, text }) {
      if (!/^(https:|\/)/i.test(href)) return escapeHtml(text);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy">`;
    },
  },
});

export function renderMarkdown(markdown: string): string {
  return marked.parse(markdown, { async: false });
}

export function prettyDate(date: string): string {
  return new Date(`${date}T12:00:00Z`)
    .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
    .toLowerCase();
}

export interface PageOptions {
  title: string;
  description: string;
  path: string;
  body: string;
  head?: string;
}

export function page(opts: PageOptions): string {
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

// The agent copy at /posts/<slug>/index.md. /admin compares the live copy
// with the saved markdown to tell whether a publish has gone out.
export function markdownCopy(post: { title: string; markdown: string }): string {
  return `# ${post.title}\n\n${post.markdown}\n`;
}

export interface PostView {
  title: string;
  date: string;
  html: string;
}

// The article markup of a post page; the build and the admin preview share it.
export function postArticle(post: PostView): string {
  return `<article class="card post">
  <header>
    <h1>${escapeHtml(post.title)}</h1>
    <p class="meta"><time datetime="${post.date}">${prettyDate(post.date)}</time> · by ${escapeHtml(SITE.author)}</p>
  </header>
  <div class="prose">
${post.html}
  </div>
</article>`;
}
