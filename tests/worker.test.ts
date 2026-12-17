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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { markdownCopy, renderMarkdown } from "../src/html.ts";
import worker, { slugify, type D1Like, type D1Statement, type Env } from "../src/worker.ts";

const ORIGIN = "https://blog.wempos-forum.com";
const GOOD_TICKET = "a".repeat(64);
const USER_TICKET = "b".repeat(64);

function fakeD1(): { d1: D1Like; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(import.meta.dirname, "../migrations/0001_init.sql"), "utf8"));
  const d1: D1Like = {
    prepare(sql) {
      let values: SQLInputValue[] = [];
      const statement: D1Statement = {
        bind(...next) {
          values = next as SQLInputValue[];
          return statement;
        },
        async first<T>() {
          return (db.prepare(sql).get(...values) as T | undefined) ?? null;
        },
        async all<T>() {
          return { results: db.prepare(sql).all(...values) as T[] };
        },
        async run() {
          return db.prepare(sql).run(...values);
        },
      };
      return statement;
    },
  };
  return { d1, db };
}

let assets: Map<string, string>;
let hookCalls: number;
let db: DatabaseSync;
let env: Env;
const realFetch = globalThis.fetch;

beforeEach(() => {
  assets = new Map([["/", "<h1>home</h1>"], ["/posts/welcome-to-the-blog/index.md", "# hi\n"]]);
  hookCalls = 0;
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "https://hook.test/deploy");
    hookCalls++;
    return new Response("{}", { status: 200 });
  };
  const fake = fakeD1();
  db = fake.db;
  env = {
    BLOG_DB: fake.d1,
    ASSETS: {
      async fetch(request) {
        const body = assets.get(new URL(request.url).pathname);
        return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
      },
    },
    ACCOUNTS_WORKER: {
      async fetch(request) {
        assert.equal(request.headers.get("x-relay-token"), "relay-test");
        assert.equal(request.headers.get("x-relay-worker"), "wempos-blog");
        const { code } = (await request.json()) as { code: string };
        if (code === GOOD_TICKET) return Response.json({ userId: 7, username: "wempo", role: "owner" });
        if (code === USER_TICKET) return Response.json({ userId: 8, username: "someone", role: "user" });
        return new Response("gone", { status: 410 });
      },
    },
    ACCOUNTS_ORIGIN: "https://accounts.wempos-forum.com",
    RELAY_TOKEN: "relay-test",
    RELAY_WORKER_NAME: "wempos-blog",
    DEPLOY_HOOK_URL: "https://hook.test/deploy",
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const response = await call(`/?wt=${GOOD_TICKET}`);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/admin");
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, /^__Host-blog_session=[0-9a-f]{64}$/);
  const csrf = (db.prepare("SELECT csrf FROM sessions").get() as { csrf: string }).csrf;
  return { cookie, csrf };
}

function post(path: string, cookie: string, fields: Record<string, string>, origin = ORIGIN) {
  return call(path, { method: "POST", headers: { cookie, origin }, body: new URLSearchParams(fields) });
}

test("plain pages go straight to the static files", async () => {
  const response = await call("/");
  assert.equal(await response.text(), "<h1>home</h1>");
});

test("signed out, /admin offers Wempo Accounts sign-in back to this origin", async () => {
  const html = await (await call("/admin")).text();
  assert.match(html, /forum crew/);
  assert.ok(html.includes(`https://accounts.wempos-forum.com/?return=${encodeURIComponent(ORIGIN)}`));
});

test("an employee signs in with a ticket and lands on the editor list", async () => {
  const { cookie } = await signIn();
  const html = await (await call("/admin", { headers: { cookie } })).text();
  assert.match(html, /hi wempo!/);
  assert.equal((db.prepare("SELECT role FROM accounts").get() as { role: string }).role, "owner");
});

test("non-employees and bad tickets don't get in", async () => {
  assert.equal((await call(`/?wt=${USER_TICKET}`)).status, 403);
  assert.equal((await call(`/?wt=${"c".repeat(64)}`)).status, 401);
  assert.equal((await call("/?wt=nope")).status, 401);
  assert.equal(count("accounts"), 0);
});

test("forms need the session's csrf token and our own Origin", async () => {
  const { cookie, csrf } = await signIn();
  const fields = { title: "x", body: "y", do: "draft" };
  assert.equal((await post("/admin/posts", cookie, { ...fields, csrf }, "https://evil.example")).status, 403);
  assert.equal((await post("/admin/posts", cookie, { ...fields, csrf: "wrong" })).status, 403);
  assert.equal((await post("/admin/posts", "", { ...fields, csrf })).status, 401);
  assert.equal(count("posts"), 0);
});

test("publishing saves the post, asks for a rebuild and only says live once it is", async () => {
  const { cookie, csrf } = await signIn();
  const response = await post("/admin/posts", cookie, { csrf, title: "Hello Crew!", summary: "hi", body: "words", do: "publish" });
  assert.equal(response.headers.get("location"), "/admin?done=published");
  assert.equal(hookCalls, 1);
  const row = db.prepare("SELECT slug, status, published_on FROM posts").get() as Record<string, string>;
  assert.deepEqual({ ...row }, { slug: "hello-crew", status: "published", published_on: new Date().toISOString().slice(0, 10) });
  assert.match(await (await call("/admin?done=published", { headers: { cookie } })).text(), /rebuilding/);
  assets.set("/posts/hello-crew/index.md", markdownCopy({ title: "Hello Crew!", markdown: "words" }));
  assert.match(await (await call("/admin", { headers: { cookie } })).text(), /live ✓/);
});

test("drafts don't rebuild; preview saves nothing", async () => {
  const { cookie, csrf } = await signIn();
  const preview = await post("/admin/posts", cookie, { csrf, title: "Peek", body: "**bold**", do: "preview" });
  assert.match(await preview.text(), /<strong>bold<\/strong>/);
  assert.equal(count("posts"), 0);
  const saved = await post("/admin/posts", cookie, { csrf, title: "Peek", body: "**bold**", do: "draft" });
  assert.equal(saved.headers.get("location"), "/admin?done=saved");
  assert.equal(hookCalls, 0);
});

test("a new post can't take a link name already on the site", async () => {
  const { cookie, csrf } = await signIn();
  const response = await post("/admin/posts", cookie, { csrf, title: "Welcome to the blog", body: "x", do: "draft" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /link name is taken/);
});

test("unpublish and delete both rebuild; delete needs the box ticked", async () => {
  const { cookie, csrf } = await signIn();
  await post("/admin/posts", cookie, { csrf, title: "Going", body: "soon", do: "publish" });
  const id = (db.prepare("SELECT id FROM posts").get() as { id: number }).id;
  const back = await post(`/admin/posts/${id}`, cookie, { csrf, title: "Going", body: "soon", do: "draft" });
  assert.equal(back.headers.get("location"), "/admin?done=unpublished");
  assert.equal(hookCalls, 1, "a second rebuild request inside 5s counts as a double submit");
  assert.equal((await post(`/admin/posts/${id}/delete`, cookie, { csrf })).status, 400);
  const gone = await post(`/admin/posts/${id}/delete`, cookie, { csrf, sure: "yes" });
  assert.equal(gone.headers.get("location"), "/admin?done=deleted");
  assert.equal(count("posts"), 0);
});

test("a broken deploy hook is reported, never hidden", async () => {
  globalThis.fetch = async () => new Response("no", { status: 500 });
  const { cookie, csrf } = await signIn();
  const response = await post("/admin/posts", cookie, { csrf, title: "Oops", body: "x", do: "publish" });
  assert.equal(response.headers.get("location"), "/admin?done=rebuild_failed");
});

test("markdown can't smuggle in HTML or script links", () => {
  const html = renderMarkdown("<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://a.example)");
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("javascript:"));
  assert.ok(html.includes('<a href="https://a.example">ok</a>'));
});

test("slugify makes tidy link names", () => {
  assert.equal(slugify("Héllo, Wörld! :3"), "hello-world-3");
  assert.match(slugify("!!!"), /^post-\d{4}-\d{2}-\d{2}$/);
});
