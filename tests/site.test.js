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

// The pages and files readers get, plus the repo's own rules.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkMode, siteFiles } from "../scripts/build.js";
import { fingerprint, html, prettyDate, raw, renderMarkdown } from "../src/site.js";

const root = join(import.meta.dirname, "..");
const post = { slug: "my-post", title: "a <b> & c", summary: "hi there", body: "hello **world**", published_on: "2026-01-02" };
const newer = { ...post, slug: "newer", title: "newer", published_on: "2026-01-03" };

test("html`` escapes everything that isn't already html", () => {
  assert.equal(html`<p title="${"\"'"}">${"<i>&"}${null}${undefined}${false}${0}</p>`.text, '<p title="&quot;&#39;">&lt;i&gt;&amp;0</p>');
  assert.equal(html`${["<", html`<b>`, raw("<i>")]}`.text, "&lt;<b><i>");
});

test("markdown can't smuggle in HTML or script links", () => {
  const { text } = renderMarkdown(`<script>alert(1)</script>

[x](javascript:alert(1)) [ok](https://a.example "it's") ![p](http://a.example/p.png) ![q](https://a.example/q.png)`);
  assert.doesNotMatch(text, /<script>|javascript:|http:/i);
  assert.match(text, /&lt;script&gt;/);
  assert.match(text, /<a href="https:\/\/a\.example" title="it&#39;s">ok<\/a>/);
  assert.match(text, /<img src="https:\/\/a\.example\/q\.png" alt="q" loading="lazy">/);
});

test("an unclosed tag can't sneak a real one in after it", () => {
  for (const tag of ["code", "kbd", "pre", "script"]) {
    assert.doesNotMatch(renderMarkdown(`a <${tag}> <img src=x onerror=alert(1) `).text, /<img/, tag);
  }
  assert.equal(renderMarkdown("a &amp; b `<i>`").text.trim(), "<p>a &amp; b <code>&lt;i&gt;</code></p>");
});

test("the build makes every page, feed and agent file, newest post first", async () => {
  const files = await siteFiles([post, newer]);
  assert.deepEqual(Object.keys(files).sort(), [
    "404.html", "_headers", "feed.xml", "index.html", "live.json", "llms.txt",
    "posts/my-post/index.html", "posts/my-post/index.md", "posts/newer/index.html", "posts/newer/index.md",
    "robots.txt", "sitemap.xml",
  ]);
  for (const file of ["index.html", "feed.xml", "sitemap.xml", "llms.txt"]) {
    assert.ok(files[file].indexOf("/posts/newer/") < files[file].indexOf("/posts/my-post/"), file);
  }
  assert.equal(files["posts/my-post/index.md"], "# a <b> & c\n\nhello **world**\n");
  assert.deepEqual(JSON.parse(files["live.json"]), { "my-post": await fingerprint(post), newer: await fingerprint(newer) });
});

test("the footer names the license in full", async () => {
  const files = await siteFiles([post]);
  for (const file of ["index.html", "404.html", "posts/my-post/index.html"]) {
    assert.match(files[file], /<footer[^]* AGPL-3\.0-or-later /, file);
  }
});

test("titles are escaped everywhere they're printed", async () => {
  const files = await siteFiles([post]);
  for (const file of ["index.html", "feed.xml", "posts/my-post/index.html"]) {
    assert.ok(files[file].includes("a &lt;b&gt; &amp; c"), file);
    assert.ok(!files[file].includes("a <b>"), file);
  }
});

test("feed and sitemap use whole addresses, and a post can't end the feed's CDATA early", async () => {
  const files = await siteFiles([{ ...post, body: "x" }]);
  assert.match(files["feed.xml"], /<link>https:\/\/blog\.wempos-forum\.com\/posts\/my-post\/<\/link>/);
  assert.match(files["sitemap.xml"], /<loc>https:\/\/blog\.wempos-forum\.com\/posts\/my-post\/<\/loc>/);
  const sneaky = await siteFiles([{ ...post, body: "x]]><item>" }]);
  assert.equal(sneaky["feed.xml"].match(/<item>/g).length, 1);
  assert.equal(sneaky["feed.xml"].match(/\]\]>/g).length, sneaky["feed.xml"].match(/<!\[CDATA\[/g).length);
  assert.equal(prettyDate("2026-12-17"), "dec 17, 2026");
});

test("pages ship no script that runs, so the strict CSP holds", async () => {
  const files = await siteFiles([{ ...post, title: "</script><script>alert(1)" }]);
  for (const [name, text] of Object.entries(files).filter(([name]) => name.endsWith(".html"))) {
    assert.ok((text.match(/<script[^>]*>/gi) ?? []).every((tag) => tag === '<script type="application/ld+json">'), name);
  }
  assert.match(files._headers, /default-src 'none'/);
});

test("the live site can never be built from the practice database", () => {
  checkMode({ BLOG_D1: "remote", WORKERS_CI: "1" });
  checkMode({ BLOG_D1: "local" });
  assert.throws(() => checkMode({ BLOG_D1: "local", WORKERS_CI: "1" }), /pnpm run deploy/);
  assert.throws(() => checkMode({}), /BLOG_D1/);
});

test("an empty blog still builds", async () => {
  assert.match((await siteFiles([]))["index.html"], /no posts yet\. soon!/);
});

test("the repo is plain JavaScript, with the licence notice on every file", () => {
  const notice = readFileSync(join(root, "scripts/header.txt"), "utf8");
  for (const folder of ["src", "scripts", "tests"]) {
    for (const file of readdirSync(join(root, folder))) {
      assert.doesNotMatch(file, /\.[cm]?tsx?$/, "no TypeScript");
      if (file.endsWith(".js")) assert.ok(readFileSync(join(root, folder, file), "utf8").startsWith(notice), file);
    }
  }
});
