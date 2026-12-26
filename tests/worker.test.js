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

// Drives the whole Worker like a browser would, on a real SQLite database
// with the real migrations.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { isSetupCode, matchStep, newSeed, openSeed, otpauthUri, sealSeed } from "../src/crypto.js";
import { visitorKey } from "../src/http.js";
import { fingerprint } from "../src/site.js";
import worker, { slugify } from "../src/worker.js";

const ORIGIN = "https://blog.wempos-forum.com";
const MIGRATIONS = join(import.meta.dirname, "../migrations");
// Made-up test values, not real secrets.
const CODE = "test-only setup code: goose wagon 7 plum";
const NEW_CODE = "test-only second code: otter lamp 3 fig";
const PASSWORD = "not a real password";
const OTHER_PASSWORD = "another made-up password";
const PEPPER = "test-only pepper, long enough to count";

// The parts of D1 the Worker uses, on node:sqlite.
function fakeD1(db) {
  const statement = (sql, values = []) => {
    const all = async () => ({ results: db.prepare(sql).all(...values) });
    return {
      bind: (...next) => statement(sql, next),
      first: async () => db.prepare(sql).get(...values) ?? null,
      all,
      run: all,
    };
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      const results = statements.map((one) => one.all()); // each runs right away, so nothing gets in between
      db.exec("COMMIT");
      return Promise.all(results);
    },
  };
}

let assets;
let hookCalls;
let db;
let env;
const realFetch = globalThis.fetch;

beforeEach(() => {
  assets = new Map([["/", "<h1>home</h1>"], ["/live.json", "{}"]]);
  hookCalls = 0;
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "https://hook.test/deploy");
    hookCalls++;
    return new Response("{}");
  };
  db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  db.exec("DELETE FROM posts");
  env = {
    BLOG_DB: fakeD1(db),
    ASSETS: {
      async fetch(request) {
        const body = assets.get(new URL(request.url).pathname);
        return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
      },
    },
    PASSWORD_PEPPER: PEPPER,
    SETUP_SECRET: CODE,
    DEPLOY_HOOK_URL: "https://hook.test/deploy",
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const call = (path, init) => worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
const post = (path, cookie, fields, origin = ORIGIN) =>
  call(path, { method: "POST", headers: { cookie, origin }, body: new URLSearchParams(fields) });
const read = async (path, cookie = "") => (await call(path, { headers: { cookie } })).text();
const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const cookieFrom = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];
const goesTo = (response) => response.headers.get("location");

const setUp = (fields = {}, origin = ORIGIN) =>
  post("/admin/setup", "", { code: CODE, username: "wempo", password: PASSWORD, again: PASSWORD, ...fields }, origin);
const tryPassword = (password, { username = "wempo", code = "", origin = ORIGIN } = {}) =>
  post("/admin/signin", "", { username, password, code }, origin);
const tryCode = (code) => tryPassword(PASSWORD, { code });

async function signIn() {
  const response = await setUp();
  assert.equal(response.status, 303);
  assert.equal(goesTo(response), "/admin");
  assert.match(response.headers.get("set-cookie"), /^__Host-blog_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax; /);
  return { cookie: cookieFrom(response), csrf: db.prepare("SELECT csrf FROM writer_sessions").get().csrf };
}

// What an authenticator app would show, worked out without src/crypto.js.
function appCode(seed, steps = 0) {
  const bits = [...seed].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const digest = createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(counter).digest();
  return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function turnOn2fa({ cookie, csrf }) {
  const start = await (await post("/admin/2fa/start", cookie, { csrf, password: PASSWORD })).text();
  const seed = /<code>([A-Z2-7]{32})<\/code>/.exec(start)[1];
  assert.match(start, /<svg class="qr"/);
  // The code from one step back, so the current one is still fresh for signing in.
  const done = await post("/admin/2fa/confirm", cookie, { csrf, code: appCode(seed, -1) });
  assert.equal(done.status, 200);
  return { seed, codes: (await done.text()).match(/[A-Z2-7]{5}-[A-Z2-7]{5}/g) };
}

// ---- readers ----

test("everything outside /admin is the static files", async () => {
  assert.equal(await read("/"), "<h1>home</h1>");
  assert.equal((await call("/administrator")).status, 404);
  assert.equal((await call(`/?wt=${"a".repeat(64)}`)).headers.get("set-cookie"), null, "old Wempo Accounts tickets do nothing");
});

// ---- setup ----

test("before setup, /admin points at the setup page; after, it asks for the password", async () => {
  assert.match(await read("/admin"), /href="\/admin\/setup"/);
  assert.match(await read("/admin/setup"), /setup code/);
  await signIn();
  const page = await read("/admin/");
  assert.match(page, /action="\/admin\/signin"/);
  assert.doesNotMatch(page, /\/admin\/setup/);
  assert.equal((await call("/admin/setup")).status, 404);
});

test("setup makes the one sign-in and never stores the password or the code", async () => {
  const { cookie } = await signIn();
  assert.match(await read("/admin", cookie), /hi wempo!/);
  const stored = JSON.stringify(db.prepare("SELECT * FROM writer").all());
  assert.ok(!stored.includes(PASSWORD) && !stored.includes(CODE));
});

test("sessions from the old Wempo Accounts sign-in don't work", async () => {
  const token = "a".repeat(64);
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
  db.exec(`INSERT INTO accounts VALUES (5, 'wempo-accounts:1', 'old', 'admin', 1); INSERT INTO sessions VALUES ('${hash}', 5, 'c', 9999999999)`);
  assert.doesNotMatch(await read("/admin", `__Host-blog_session=${token}`), /write a new post/);
});

test("setup refuses a wrong code, a weak password, a mismatch, a bad name and other sites", async () => {
  assert.equal((await setUp({ code: "nope" })).status, 403);
  assert.equal((await setUp({ password: "short", again: "short" })).status, 400);
  assert.equal((await setUp({ again: OTHER_PASSWORD })).status, 400);
  const badName = await setUp({ username: "<b>" });
  assert.equal(badName.status, 400);
  assert.doesNotMatch(await badName.text(), /<b>/);
  assert.equal((await setUp({}, "https://evil.example")).status, 403);
  assert.equal(count("writer"), 0);
});

test("a setup code works once; a new one makes a new password and signs everyone out", async () => {
  const { cookie } = await signIn();
  const other = { password: OTHER_PASSWORD, again: OTHER_PASSWORD };
  assert.equal((await setUp(other)).status, 404);
  env.SETUP_SECRET = `${NEW_CODE}\n`; // pasted with a line break
  assert.equal((await setUp(other)).status, 403, "the old code is dead");
  assert.equal((await setUp({ ...other, code: NEW_CODE })).status, 303);
  env.SETUP_SECRET = CODE;
  assert.equal((await setUp()).status, 404, "going back to an older code doesn't bring it back to life");
  assert.doesNotMatch(await read("/admin", cookie), /hi wempo!/);
  assert.equal((await tryPassword(PASSWORD)).status, 401);
  assert.equal((await tryPassword(OTHER_PASSWORD)).status, 303);
  assert.equal(count("writer"), 1);
});

test("two people racing with one code: only the first gets in, and stays in", async () => {
  const replies = await Promise.all([setUp(), setUp({ username: "sneaky" })]);
  assert.equal(replies.filter((reply) => reply.status === 303).length, 1);
  assert.equal(count("writer"), 1);
  assert.equal(count("writer_sessions"), 1);
});

test("an easy code or a missing pepper keeps setup and sign-in shut", async () => {
  for (const easy of [undefined, "short", "a".repeat(40), "goose7plum".repeat(4), "0123456789abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnmqwertyuiop"]) {
    assert.equal(isSetupCode(easy), false, easy);
  }
  env.SETUP_SECRET = "a".repeat(40);
  assert.equal((await setUp({ code: "a".repeat(40) })).status, 404);
  env.SETUP_SECRET = CODE;
  env.PASSWORD_PEPPER = undefined;
  assert.equal((await setUp()).status, 404);
  assert.equal((await tryPassword(PASSWORD)).status, 503);
  assert.match(await read("/admin"), /isn't switched on yet/);
});

// ---- signing in ----

test("the password signs in; anything wrong gets the same answer", async () => {
  assert.equal((await tryPassword(PASSWORD)).status, 401, "nothing set up yet");
  await signIn();
  const good = await tryPassword(PASSWORD, { username: " Wempo " });
  assert.equal(good.status, 303);
  assert.match(await read("/admin", cookieFrom(good)), /hi wempo!/);
  const wrongPassword = await tryPassword(OTHER_PASSWORD);
  const wrongName = await tryPassword(PASSWORD, { username: "someone" });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongName.status, 401);
  assert.equal(await wrongPassword.text(), await wrongName.text());
  assert.equal((await tryPassword(PASSWORD, { origin: "https://evil.example" })).status, 403);
});

test("a sign-in that was already on its way doesn't survive a new password", async () => {
  await signIn();
  env.SETUP_SECRET = NEW_CODE;
  const db1 = env.BLOG_DB;
  let hasReset = false;
  // The reset lands right before the old password's session is saved.
  env.BLOG_DB = { ...db1, prepare: db1.prepare, batch: async (statements) => {
    if (!hasReset) {
      hasReset = true;
      assert.equal((await setUp({ code: NEW_CODE, password: OTHER_PASSWORD, again: OTHER_PASSWORD })).status, 303);
    }
    return db1.batch(statements);
  } };
  assert.equal((await tryPassword(PASSWORD)).status, 401);
  assert.equal(count("writer_sessions"), 1);
});

test("signing out ends the session, and so does time", async () => {
  const { cookie, csrf } = await signIn();
  const other = cookieFrom(await tryPassword(PASSWORD));
  const out = await post("/admin/signout", cookie, { csrf });
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.doesNotMatch(await read("/admin", cookie), /hi wempo!/);
  assert.match(await read("/admin", other), /hi wempo!/);
  db.exec("UPDATE writer_sessions SET expires_at = 1");
  assert.doesNotMatch(await read("/admin", other), /hi wempo!/);
});

test("sign-in and setup both stop at the rate limit", async () => {
  await signIn();
  env.SIGNIN_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await tryPassword(PASSWORD)).status, 429);
  env.SETUP_SECRET = NEW_CODE;
  assert.equal((await setUp({ code: NEW_CODE })).status, 429);
});

test("visitorKey makes one key per visitor", () => {
  const key = (ip) => visitorKey(new Request(ORIGIN, { headers: ip ? { "cf-connecting-ip": ip } : {} }));
  assert.equal(key("203.0.113.7"), "203.0.113.7");
  assert.equal(key("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(key("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(key("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(key("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(key("::1"), "0:0:0:0::/64");
  assert.equal(key(null), "unknown");
  assert.equal(key("not:an:ip"), "unknown");
});

// ---- 2FA ----

test("codes match RFC 6238, with one step of drift", async () => {
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // the RFC's test key
  assert.equal(await matchStep(seed, "287082", 59), 1);
  assert.equal(await matchStep(seed, "081804", 1111111109), 37037036);
  assert.equal(await matchStep(seed, "287082", 89), 1);
  assert.equal(await matchStep(seed, "287082", 120), null);
  assert.equal(await matchStep(seed, "nope", 59), null);
  assert.match(otpauthUri(seed, "Wempo's Blog", "a b"), /^otpauth:\/\/totp\/Wempo's%20Blog:a%20b\?secret=GEZ/);
});

test("a locked seed only opens with the same pepper, untouched", async () => {
  const seed = newSeed();
  const box = await sealSeed(seed, PEPPER);
  assert.ok(!box.includes(seed));
  assert.equal(await openSeed(box, PEPPER), seed);
  assert.equal(await openSeed(box, `${PEPPER}!`), null);
  assert.equal(await openSeed(box.slice(0, -1) + (box.endsWith("0") ? "1" : "0"), PEPPER), null);
  assert.equal(await openSeed(seed, PEPPER), null);
});

test("2FA is off until a right code proves the app has the seed", async () => {
  const { cookie, csrf } = await signIn();
  assert.equal((await post("/admin/2fa/start", cookie, { csrf, password: OTHER_PASSWORD })).status, 401);
  assert.equal((await post("/admin/2fa/confirm", cookie, { csrf, code: "123456" })).status, 400);
  await post("/admin/2fa/start", cookie, { csrf, password: PASSWORD });
  const wrong = await post("/admin/2fa/confirm", cookie, { csrf, code: "nope" });
  assert.equal(wrong.status, 401);
  assert.doesNotMatch(await wrong.text(), /[A-Z2-7]{32}|<svg/, "the seed is only shown right after the password");
  assert.equal((await tryPassword(PASSWORD)).status, 303, "a half-done setup never locks you out");
  assert.doesNotMatch(await read("/admin"), /2FA code/);
});

test("with 2FA on, the password alone isn't enough and a code works once", async () => {
  const session = await signIn();
  const other = cookieFrom(await tryPassword(PASSWORD));
  const { seed, codes } = await turnOn2fa(session);
  assert.equal(codes.length, 10);
  assert.match(await read("/admin", session.cookie), /hi wempo!/);
  assert.doesNotMatch(await read("/admin", other), /hi wempo!/, "other sign-ins end");
  const stored = JSON.stringify([db.prepare("SELECT * FROM writer").all(), db.prepare("SELECT * FROM recovery_codes").all()]);
  assert.ok(!stored.includes(seed) && !codes.some((code) => stored.includes(code) || stored.includes(code.replace("-", ""))));

  assert.match(await read("/admin"), /2FA code/);
  assert.equal((await tryCode(appCode(seed, -1))).status, 401, "the code that turned it on is used up");
  const noCode = await tryPassword(PASSWORD);
  const wrongPassword = await tryPassword(OTHER_PASSWORD, { code: appCode(seed) });
  assert.equal(noCode.status, 401);
  assert.equal(wrongPassword.status, 401);
  assert.equal(await noCode.text(), await wrongPassword.text(), "doesn't say which part was wrong");
  const code = appCode(seed);
  assert.equal((await tryCode(code)).status, 303);
  assert.equal((await tryCode(code)).status, 401, "same code again");
  assert.equal((await tryCode(appCode(seed, 1))).status, 303);
});

test("a recovery code signs in once, however it's typed", async () => {
  const session = await signIn();
  const { codes } = await turnOn2fa(session);
  const typed = ` ${codes[0].toLowerCase().replace("-", " ")} `;
  assert.equal((await tryCode(typed)).status, 303);
  assert.equal((await tryCode(typed)).status, 401);
  assert.match(await read("/admin/2fa", session.cookie), /9 recovery codes left/);
});

test("finishing 2FA twice keeps the first set of recovery codes", async () => {
  const { cookie, csrf } = await signIn();
  const start = await (await post("/admin/2fa/start", cookie, { csrf, password: PASSWORD })).text();
  const code = appCode(/<code>([A-Z2-7]{32})<\/code>/.exec(start)[1]);
  const replies = await Promise.all([1, 2].map(() => post("/admin/2fa/confirm", cookie, { csrf, code })));
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409]);
  const [shown] = (await replies.find((reply) => reply.status === 200).text()).match(/[A-Z2-7]{5}-[A-Z2-7]{5}/);
  assert.equal(count("recovery_codes"), 10);
  assert.equal((await tryCode(shown)).status, 303);
});

test("turning 2FA off needs a code and clears the recovery codes", async () => {
  const session = await signIn();
  const { cookie, csrf } = session;
  const { codes } = await turnOn2fa(session);
  assert.equal((await post("/admin/2fa/start", cookie, { csrf, password: PASSWORD })).status, 409);
  assert.equal((await post("/admin/2fa/off", cookie, { csrf, code: "AAAAA-AAAAA" })).status, 401);
  assert.equal((await post("/admin/2fa/off", cookie, { csrf, code: codes[1] })).status, 303);
  assert.equal(count("recovery_codes"), 0);
  assert.equal((await tryPassword(PASSWORD)).status, 303);
});

test("a new setup code also clears 2FA, for a lost phone", async () => {
  await turnOn2fa(await signIn());
  env.SETUP_SECRET = NEW_CODE;
  assert.equal((await setUp({ code: NEW_CODE })).status, 303);
  assert.equal((await tryPassword(PASSWORD)).status, 303);
  assert.equal(count("recovery_codes"), 0);
});

test("too many wrong codes switch the app's codes off until a recovery code gets used", async () => {
  const { seed, codes } = await turnOn2fa(await signIn());
  for (let i = 0; i < 50; i++) assert.equal((await tryCode("nope")).status, 401);
  assert.equal((await tryCode(appCode(seed))).status, 401);
  assert.equal((await tryCode(codes[0])).status, 303);
  assert.equal((await tryCode(appCode(seed, 1))).status, 303);
});

test("code guesses share one limit across every address", async () => {
  await turnOn2fa(await signIn());
  const keys = [];
  env.SIGNIN_LIMITER = { limit: async ({ key }) => { keys.push(key); return { success: key !== "code:writer" }; } };
  assert.equal((await tryCode("123456")).status, 429);
  assert.equal((await tryPassword(OTHER_PASSWORD)).status, 401, "strangers without the password can't fill that limit");
  assert.equal(keys.filter((key) => key === "code:writer").length, 1);
});

// ---- posts ----

test("every form that changes something needs a session, its token and our own Origin", async () => {
  const { cookie, csrf } = await signIn();
  await post("/admin/posts", cookie, { csrf, title: "x", body: "y", do: "draft" });
  const { id } = db.prepare("SELECT id FROM posts").get();
  const forms = ["/admin/posts", `/admin/posts/${id}`, `/admin/posts/${id}/delete`, "/admin/rebuild", "/admin/signout", "/admin/2fa/start", "/admin/2fa/confirm", "/admin/2fa/off"];
  for (const form of forms) {
    const fields = { title: "changed", body: "y", do: "publish", sure: "yes", password: PASSWORD };
    assert.equal((await post(form, cookie, { ...fields, csrf }, "https://evil.example")).status, 403, form);
    assert.equal((await post(form, cookie, { ...fields, csrf: "wrong" })).status, 403, form);
    assert.equal((await post(form, "", { ...fields, csrf })).status, 401, form);
  }
  assert.deepEqual(db.prepare("SELECT title FROM posts").all().map((row) => row.title), ["x"]);
  assert.equal(hookCalls, 0);
  const notAForm = await call("/admin/posts", { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: "{}" });
  assert.equal(notAForm.status, 400);
});

test("publishing saves the post, asks for a rebuild and only says live once it is", async () => {
  const { cookie, csrf } = await signIn();
  const response = await post("/admin/posts", cookie, { csrf, title: "Hello Crew!", summary: "hi", body: "words", do: "publish" });
  assert.equal(goesTo(response), "/admin?done=published");
  assert.equal(hookCalls, 1);
  const row = db.prepare("SELECT * FROM posts").get();
  assert.equal(row.slug, "hello-crew");
  assert.equal(row.status, "published");
  assert.equal(row.published_on, new Date().toISOString().slice(0, 10));
  assert.match(await read("/admin", cookie), /rebuilding…/);
  assets.set("/live.json", JSON.stringify({ "hello-crew": await fingerprint(row) }));
  assert.match(await read("/admin", cookie), /live ✓/);
  // Only the summary changed: that isn't live yet either.
  await post(`/admin/posts/${row.id}`, cookie, { csrf, title: "Hello Crew!", summary: "hey", body: "words", do: "publish" });
  assert.doesNotMatch(await read("/admin", cookie), /live ✓/);
});

test("two quick publishes both ask for a rebuild", async () => {
  const { cookie, csrf } = await signIn();
  await post("/admin/posts", cookie, { csrf, title: "one", body: "x", do: "publish" });
  await post("/admin/posts", cookie, { csrf, title: "two", body: "x", do: "publish" });
  assert.equal(hookCalls, 2);
});

test("drafts don't rebuild; preview saves nothing", async () => {
  const { cookie, csrf } = await signIn();
  const preview = await (await post("/admin/posts", cookie, { csrf, title: "Peek", body: "**bold** </textarea><b>", do: "preview" })).text();
  assert.match(preview, /<strong>bold<\/strong>/);
  assert.doesNotMatch(preview, /<b>/);
  assert.equal(count("posts"), 0);
  const saved = await post("/admin/posts", cookie, { csrf, title: "Peek", body: "**bold**", do: "draft" });
  assert.equal(goesTo(saved), "/admin?done=saved");
  assert.equal(hookCalls, 0);
});

test("a link name can't be used twice, and never changes after", async () => {
  const { cookie, csrf } = await signIn();
  const fields = { csrf, title: "Welcome", body: "x", do: "draft" };
  await post("/admin/posts", cookie, fields);
  const again = await post("/admin/posts", cookie, fields);
  assert.equal(again.status, 400);
  assert.match(await again.text(), /link name is taken/);
  const { id } = db.prepare("SELECT id FROM posts").get();
  await post(`/admin/posts/${id}`, cookie, { ...fields, title: "New title", slug: "sneaky" });
  assert.deepEqual({ ...db.prepare("SELECT slug, title FROM posts").get() }, { slug: "welcome", title: "New title" });
});

test("unpublish and delete both rebuild; republishing keeps the first date; delete needs the box ticked", async () => {
  const { cookie, csrf } = await signIn();
  const fields = { csrf, title: "Going", body: "soon" };
  await post("/admin/posts", cookie, { ...fields, do: "publish" });
  const { id } = db.prepare("SELECT id FROM posts").get();
  db.exec("UPDATE posts SET published_on = '2026-01-02'");
  assert.equal(goesTo(await post(`/admin/posts/${id}`, cookie, { ...fields, do: "draft" })), "/admin?done=unpublished");
  await post(`/admin/posts/${id}`, cookie, { ...fields, do: "publish" });
  assert.equal(db.prepare("SELECT published_on FROM posts").get().published_on, "2026-01-02");
  assert.equal((await post(`/admin/posts/${id}/delete`, cookie, { csrf })).status, 400);
  assert.equal(goesTo(await post(`/admin/posts/${id}/delete`, cookie, { csrf, sure: "yes" })), "/admin?done=deleted");
  assert.equal(count("posts"), 0);
  assert.equal(hookCalls, 4);
  assert.equal((await call(`/admin/posts/${id}`, { headers: { cookie } })).status, 404);
});

test("a rebuild that didn't start is reported, never hidden, and can be asked for again", async (t) => {
  const { cookie, csrf } = await signIn();
  const workingHook = globalThis.fetch;
  const log = t.mock.method(console, "error", () => {});
  globalThis.fetch = async () => { throw new TypeError("failed: https://hook.test/deploy"); };
  const fields = { csrf, title: "Oops", body: "x", do: "publish" };
  assert.equal(goesTo(await post("/admin/posts", cookie, fields)), "/admin?done=rebuild_failed");
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /hook\.test/, "the hook's address is a secret");
  const list = await read("/admin?done=rebuild_failed", cookie);
  assert.match(list, /the rebuild didn&#39;t start/);
  assert.match(list, /didn&#39;t go out yet/);
  globalThis.fetch = workingHook;
  assert.equal(goesTo(await post("/admin/rebuild", cookie, { csrf })), "/admin?done=rebuilding");
  assert.match(await read("/admin", cookie), /rebuilding…/);
});

test("slugify makes tidy link names", () => {
  assert.equal(slugify("Héllo, Wörld! :3"), "hello-world-3");
  assert.equal(slugify(`${"a".repeat(79)} b`), "a".repeat(79));
  assert.match(slugify("!!!"), /^post-\d{4}-\d{2}-\d{2}$/);
});

test("a crash shows a plain oops page, not the error", async (t) => {
  t.mock.method(console, "error", () => {});
  env.BLOG_DB = { prepare() { throw new Error("secret detail"); } };
  const response = await call("/admin");
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /secret detail/);
});
