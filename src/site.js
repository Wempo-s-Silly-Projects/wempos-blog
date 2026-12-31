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

// What the build (scripts/build.js) and the /admin pages share: the page
// around everything, the markdown renderer and the article, so a preview
// looks exactly like the published post.

import { Marked, Renderer } from "marked";
import { sha256 } from "./crypto.js";

export const SITE = {
  url: "https://blog.wempos-forum.com",
  name: "Wempo's Blog",
  tagline: "little notes from the desk behind the forum",
  author: "Wempo",
  forum: "https://wempos-forum.com",
  source: "https://github.com/Wempo-s-Silly-Projects/wempos-blog",
  lang: "en",
};

// ---- HTML that escapes by itself ----
// html`<p>${text}</p>` escapes every value, unless the value was made by
// html`` or raw() too. Lists are joined; null, undefined and false print nothing.

class Html {
  constructor(text) {
    this.text = text;
  }
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function print(value) {
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(print).join("");
  if (value === null || value === undefined || value === false) return "";
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

export const html = (strings, ...values) => new Html(String.raw({ raw: strings }, ...values.map(print)));
// Only for text that is already safe HTML. Never for something a person typed.
export const raw = (text) => new Html(text);

// ---- markdown ----
// Raw HTML in a post is shown as text, never run. Links keep to http(s),
// mailto and paths on this site; pictures to https and paths on this site.

const SAFE_LINK = /^(https?:|mailto:|\/|#)/i;
const SAFE_IMAGE = /^(https:|\/)/i;
const titleAttribute = (title) => title && html` title="${title}"`;

const marked = new Marked({
  gfm: true,
  renderer: {
    html({ text }) {
      return print(text);
    },
    // marked trusts the text after a <code>, <pre>, <kbd> or <script> tag. We don't.
    text(token) {
      return Renderer.prototype.text.call(this, { ...token, escaped: false });
    },
    link({ href, title, tokens }) {
      const label = raw(this.parser.parseInline(tokens));
      return print(SAFE_LINK.test(href) ? html`<a href="${href}"${titleAttribute(title)}>${label}</a>` : label);
    },
    image({ href, title, text }) {
      return print(SAFE_IMAGE.test(href) ? html`<img src="${href}" alt="${text}"${titleAttribute(title)} loading="lazy">` : text);
    },
  },
});

export const renderMarkdown = (markdown) => raw(marked.parse(markdown, { async: false }));

// The copy for agents at /posts/<slug>/index.md.
export const markdownCopy = (post) => `# ${post.title}\n\n${post.body}\n`;

// What a published post looks like, as one hash. The build lists these in
// /live.json and /admin compares them with what's saved, so it only says
// "live" when readers really have this version.
export const fingerprint = (post) => sha256(JSON.stringify([post.title, post.summary, post.published_on, post.body]));

// ---- pages ----

export function prettyDate(date) {
  return new Date(`${date}T12:00:00Z`)
    .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
    .toLowerCase();
}

export function postArticle({ title, published_on: date, body }) {
  return html`<article class="card post">
  <header>
    <h1>${title}</h1>
    <p class="meta"><time datetime="${date}">${prettyDate(date)}</time> · by ${SITE.author}</p>
  </header>
  <div class="prose">
${renderMarkdown(body)}
  </div>
</article>`;
}

export function page({ title, description, path, head, body }) {
  return html`<!doctype html>
<html lang="${SITE.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title === SITE.name ? title : `${title} · ${SITE.name}`}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${SITE.url}${path}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/comic-neue-regular.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/style.css">
<link rel="alternate" type="application/rss+xml" title="${SITE.name}" href="/feed.xml">
<meta property="og:site_name" content="${SITE.name}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${SITE.url}${path}">
<meta name="theme-color" content="#f7efdc" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131b27" media="(prefers-color-scheme: dark)">
${head}</head>
<body>
<a class="skip-link" href="#main">skip to the posts</a>
<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">W</span><span>${SITE.name}</span></a>
    <nav aria-label="Blog">
      <a href="/feed.xml">rss</a>
      <a href="${SITE.forum}/">the forum</a>
    </nav>
  </div>
</header>
<main id="main" class="wrap">
${body}
</main>
<footer class="site-footer">
  <div class="wrap">
    <p>made with love + markdown · AGPL-3.0-or-later · <a href="${SITE.source}">source on GitHub</a> · <a href="${SITE.forum}/">back to the forum</a></p>
  </div>
</footer>
</body>
</html>
`.text;
}
