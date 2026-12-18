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

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  HEADERS,
  build,
  escapeHtml,
  postFromRow,
  sortPosts,
  prettyDate,
  renderFeed,
  renderHome,
  renderPost,
  renderSitemap,
} from "../scripts/build.ts";

const root = join(import.meta.dirname, "..");
const row = { slug: "my-post", title: "a <b> & c", summary: "hi there", body: "hello **world**", published_on: "2026-01-02" };

test("postFromRow turns a D1 row into a post", () => {
  const post = postFromRow(row);
  assert.equal(post.slug, "my-post");
  assert.equal(post.date, "2026-01-02");
  assert.equal(post.title, "a <b> & c");
  assert.equal(post.summary, "hi there");
  assert.equal(post.markdown, "hello **world**");
  assert.match(post.html, /<strong>world<\/strong>/);
});

test("sortPosts puts the newest first and refuses two posts with one slug", () => {
  const older = postFromRow({ ...row, slug: "older", published_on: "2026-01-01" });
  assert.deepEqual(sortPosts([older, postFromRow(row)]).map((p) => p.slug), ["my-post", "older"]);
  assert.throws(() => sortPosts([postFromRow(row), postFromRow(row)]), /share the slug/);
});

test("the build won't run without D1", async () => {
  await assert.rejects(build(root, undefined), /BLOG_D1/);
});

test("titles are escaped everywhere they're printed", () => {
  const post = postFromRow(row);
  for (const html of [renderHome([post]), renderPost(post), renderFeed([post])]) {
    assert.ok(!html.includes("a <b> & c"));
    assert.ok(html.includes(escapeHtml("a <b> & c")));
  }
});

test("dates read nicely and feed/sitemap use absolute URLs", () => {
  assert.equal(prettyDate("2026-12-17"), "dec 17, 2026");
  const post = postFromRow(row);
  assert.match(renderFeed([post]), /<link>https:\/\/blog\.wempos-forum\.com\/posts\/my-post\/<\/link>/);
  assert.match(renderSitemap([post]), /<loc>https:\/\/blog\.wempos-forum\.com\/posts\/my-post\/<\/loc>/);
});

test("pages ship no script that runs, so the strict CSP holds", () => {
  const post = postFromRow(row);
  for (const html of [renderHome([post]), renderPost(post)]) {
    const scripts = html.match(/<script[^>]*>/g) ?? [];
    assert.ok(scripts.every((tag) => tag === '<script type="application/ld+json">'));
  }
  assert.match(HEADERS, /default-src 'none'/);
});

test("build writes every page, feed and agent file", async () => {
  const count = await build(root, [postFromRow(row), postFromRow({ ...row, slug: "second", published_on: "2026-01-03" })]);
  assert.equal(count, 2);
  const dist = join(root, "dist");
  for (const file of ["index.html", "404.html", "feed.xml", "sitemap.xml", "robots.txt", "llms.txt", "_headers", "style.css"]) {
    assert.ok((await readFile(join(dist, file), "utf8")).length > 0, file);
  }
  for (const slug of await readdir(join(dist, "posts"))) {
    assert.match(await readFile(join(dist, "posts", slug, "index.html"), "utf8"), /<article class="card post">/);
    assert.match(await readFile(join(dist, "posts", slug, "index.md"), "utf8"), /^# /);
  }
});
