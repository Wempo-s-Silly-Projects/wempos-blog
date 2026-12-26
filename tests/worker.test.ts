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
// Made-up test values, not real secrets.
const CODE = "test-only setup code: goose wagon 7 plum";
const NEW_CODE = "test-only second code: otter lamp 3 fig";
const PASSWORD = "not a real password";
const OTHER_PASSWORD = "another made-up password";

function fakeD1(): { d1: D1Like; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0003_own_sign_in.sql"]) {
    db.exec(readFileSync(join(import.meta.dirname, "../migrations", file), "utf8"));
  }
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
    PASSWORD_PEPPER: "test-only pepper, long enough to count",
    SETUP_SECRET: CODE,
    DEPLOY_HOOK_URL: "https://hook.test/deploy",
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

const setUp = (fields: Record<string, string> = {}, origin = ORIGIN) =>
  post("/admin/setup", "", { code: CODE, username: "wempo", password: PASSWORD, again: PASSWORD, ...fields }, origin);
const tryPassword = (password: string, username = "wempo", origin = ORIGIN) =>
  post("/admin/signin", "", { username, password }, origin);
const cookieFrom = (response: Response): string => (response.headers.get("set-cookie") ?? "").split(";")[0];

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const response = await setUp();
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/admin");
  const cookie = cookieFrom(response);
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

test("before setup, /admin points at the setup page; after, it asks for the password", async () => {
  assert.match(await (await call("/admin")).text(), /href="\/admin\/setup"/);
  assert.match(await (await call("/admin/setup")).text(), /setup code/);
  await signIn();
  const html = await (await call("/admin")).text();
  assert.match(html, /action="\/admin\/signin"/);
  assert.ok(!html.includes("/admin/setup"));
  assert.equal((await call("/admin/setup")).status, 404);
});

test("setup makes the one sign-in and lands on the editor list", async () => {
  const { cookie } = await signIn();
  assert.match(await (await call("/admin", { headers: { cookie } })).text(), /hi wempo!/);
  const row = db.prepare("SELECT * FROM sign_in").get() as Record<string, string>;
  assert.ok(!JSON.stringify(row).includes(PASSWORD));
  assert.ok(!JSON.stringify(row).includes(CODE));
});

test("setup takes over the existing owner row, so old posts keep their author, and ends old sessions", async () => {
  db.exec(`INSERT INTO accounts (id, sso_subject, username, role, created_at) VALUES (5, 'wempo-accounts:1', 'old', 'owner', 1);
    INSERT INTO sessions VALUES ('${"0".repeat(64)}', 5, 'c', 9999999999);`);
  await signIn();
  assert.deepEqual({ ...db.prepare("SELECT id, username FROM accounts").get() }, { id: 5, username: "wempo" });
  assert.equal(count("sessions"), 1);
});

test("setup refuses a wrong code, a weak password, a mismatch, a bad name and other sites", async () => {
  assert.equal((await setUp({ code: "nope" })).status, 403);
  assert.equal((await setUp({ password: "short", again: "short" })).status, 400);
  assert.equal((await setUp({ again: OTHER_PASSWORD })).status, 400);
  assert.equal((await setUp({ username: "<b>" })).status, 400);
  assert.equal((await setUp({}, "https://evil.example")).status, 403);
  assert.equal(count("sign_in"), 0);
  assert.equal(count("accounts"), 0);
});

test("a setup code works once; a new one makes a new password and signs everyone out", async () => {
  const { cookie } = await signIn();
  assert.equal((await setUp({ password: OTHER_PASSWORD, again: OTHER_PASSWORD })).status, 404);
  env.SETUP_SECRET = NEW_CODE;
  assert.equal((await setUp({ password: OTHER_PASSWORD, again: OTHER_PASSWORD })).status, 403, "the old code is dead");
  assert.equal((await setUp({ code: NEW_CODE, password: OTHER_PASSWORD, again: OTHER_PASSWORD })).status, 303);
  assert.doesNotMatch(await (await call("/admin", { headers: { cookie } })).text(), /hi wempo!/);
  assert.equal((await tryPassword(PASSWORD)).status, 401);
  assert.equal((await tryPassword(OTHER_PASSWORD)).status, 303);
  assert.equal(count("sign_in"), 1);
  assert.equal(count("accounts"), 1);
});

test("two people racing with one code: only the first gets in", async () => {
  const replies = await Promise.all([setUp(), setUp({ username: "sneaky" })]);
  assert.deepEqual(replies.map((r) => r.status).filter((status) => status === 303).length, 1);
  assert.equal(count("sign_in"), 1);
  assert.equal(count("sessions"), 1);
});

test("an easy code or a missing pepper keeps setup and sign-in shut", async () => {
  env.SETUP_SECRET = "a".repeat(40);
  assert.equal((await setUp({ code: "a".repeat(40) })).status, 404);
  env.SETUP_SECRET = CODE;
  env.PASSWORD_PEPPER = undefined;
  assert.equal((await setUp()).status, 404);
  assert.equal((await tryPassword(PASSWORD)).status, 503);
  assert.match(await (await call("/admin")).text(), /isn't switched on yet/);
});

test("the password signs in; anything wrong gets the same answer", async () => {
  assert.equal((await tryPassword(PASSWORD)).status, 401, "nothing set up yet");
  await signIn();
  const good = await tryPassword(PASSWORD, " Wempo ");
  assert.equal(good.status, 303);
  assert.match(await (await call("/admin", { headers: { cookie: cookieFrom(good) } })).text(), /hi wempo!/);
  const wrongPassword = await tryPassword(OTHER_PASSWORD);
  const wrongName = await tryPassword(PASSWORD, "someone");
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongName.status, 401);
  assert.equal(await wrongPassword.text(), await wrongName.text());
  assert.equal((await tryPassword(PASSWORD, "wempo", "https://evil.example")).status, 403);
});

test("sign-in and setup both stop at the rate limit", async () => {
  await signIn();
  env.SIGNIN_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await tryPassword(PASSWORD)).status, 429);
  env.SETUP_SECRET = NEW_CODE;
  assert.equal((await setUp({ code: NEW_CODE })).status, 429);
});

test("Wempo Accounts tickets don't do anything any more", async () => {
  const response = await call(`/?wt=${"a".repeat(64)}`);
  assert.equal(await response.text(), "<h1>home</h1>");
  assert.equal(response.headers.get("set-cookie"), null);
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
