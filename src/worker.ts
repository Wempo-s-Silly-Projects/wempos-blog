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

// The blog's Worker. It only runs for /admin; every other path is a static
// file served for free (wrangler.jsonc run_worker_first). /admin is where
// Wempo writes posts into the blog's D1, behind the blog's own username and
// password. Publishing asks Workers Builds to rebuild the static site, so
// readers never cost a Worker request. Pages are plain forms: no client
// JavaScript anywhere.

import { SITE, escapeHtml, markdownCopy, page, postArticle, renderMarkdown } from "./html.ts";
import {
  hashPassword, isValidPassword, isValidPepper, isValidSetupSecret, randomHex, sameString, sha256, verifyPassword,
} from "./password.ts";
import { matchStep, newRecoveryCodes, newSeed, openSeed, otpauthUri, plainRecoveryCode, qrSvg, sealSeed } from "./totp.ts";

// Just the parts of the Workers runtime types this file uses, so the same
// code type-checks under Node for the tests.
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface D1Like {
  prepare(sql: string): D1Statement;
}
export interface FetcherLike {
  fetch(request: Request): Promise<Response>;
}
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
export interface Env {
  ASSETS: FetcherLike;
  BLOG_DB: D1Like;
  PASSWORD_PEPPER?: string;
  SETUP_SECRET?: string;
  DEPLOY_HOOK_URL?: string;
  SIGNIN_LIMITER?: RateLimiter;
  WRITE_LIMITER?: RateLimiter;
}

interface Account {
  id: number;
  username: string;
  role: string;
}
interface Session {
  account: Account;
  csrf: string;
}
interface PostRow {
  id: number;
  slug: string;
  title: string;
  summary: string;
  body: string;
  status: "draft" | "published";
  published_on: string | null;
  rebuild_requested_at: number | null;
  updated_at: number;
}

const SESSION_COOKIE = "__Host-blog_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const REBUILD_GRACE_SECONDS = 10 * 60; // a rebuild normally lands in ~1 min
const DOUBLE_SUBMIT_SECONDS = 5;
const LIMITS = { title: 150, summary: 300, body: 100_000, slug: 80 } as const;
const USERNAME = /^[a-z0-9_-]{2,32}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const ADMIN_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data: https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const now = (): number => Math.floor(Date.now() / 1000);
const today = (): string => new Date().toISOString().slice(0, 10);

function adminPage(title: string, body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(page({ title, description: title, path: "/admin", body }), {
    status,
    headers: { ...ADMIN_HEADERS, ...extra },
  });
}
const redirect = (location: string, extra: Record<string, string> = {}): Response =>
  new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extra } });

async function limited(limiter: RateLimiter | undefined, key: string): Promise<void> {
  if (limiter && !(await limiter.limit({ key })).success) {
    throw new HttpError(429, "whoa, slow down a sec! try again in a minute.");
  }
}

// ---- sessions ----

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

async function readSession(request: Request, env: Env): Promise<Session | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await env.BLOG_DB.prepare(
    `SELECT s.csrf, a.id, a.username, a.role FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(await sha256(token), now()).first<{ csrf: string; id: number; username: string; role: string }>();
  return row ? { csrf: row.csrf, account: { id: row.id, username: row.username, role: row.role } } : null;
}

async function createSession(env: Env, accountId: number): Promise<string> {
  const token = randomHex(32);
  await env.BLOG_DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now()).run();
  await env.BLOG_DB.prepare("INSERT INTO sessions (token_hash, account_id, csrf, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), accountId, randomHex(16), now() + SESSION_TTL_SECONDS).run();
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}
const CLEAR_COOKIE = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

// ---- sign-in ----

interface SignInRow {
  account_id: number;
  username: string;
  password_salt: string;
  password_hash: string;
  setup_hash: string;
  totp_secret: string | null;
  totp_pending: string | null;
}

const signInRow = (env: Env): Promise<SignInRow | null> =>
  env.BLOG_DB.prepare("SELECT * FROM sign_in WHERE id = 1").first<SignInRow>();

// The hash of the setup code while it can still be used, or null. Each code
// works once; forgot the password? put a new SETUP_SECRET on the Worker.
async function openSetup(env: Env, row: SignInRow | null): Promise<string | null> {
  if (!isValidPepper(env.PASSWORD_PEPPER) || !isValidSetupSecret(env.SETUP_SECRET)) return null;
  const setupHash = await sha256(env.SETUP_SECRET);
  return row?.setup_hash === setupHash ? null : setupHash;
}

// Forms without a session yet: our own Origin, then the rate limit.
async function readSignedOutForm(request: Request, env: Env, url: URL): Promise<FormData> {
  checkOrigin(request, url);
  await limited(env.SIGNIN_LIMITER, request.headers.get("cf-connecting-ip") ?? "unknown");
  return request.formData();
}

async function signIn(request: Request, env: Env, url: URL): Promise<Response> {
  const form = await readSignedOutForm(request, env, url);
  if (!isValidPepper(env.PASSWORD_PEPPER)) throw new HttpError(503, "sign-in isn't switched on yet.");
  const password = field(form, "password");
  const row = await signInRow(env);
  if (row && isValidPassword(password)) {
    // Both are always checked, so a wrong name takes as long as a wrong password.
    const passwordFits = await verifyPassword(password, row.password_salt, row.password_hash, env.PASSWORD_PEPPER);
    const nameFits = field(form, "username").trim().toLowerCase() === row.username.toLowerCase();
    if (passwordFits && nameFits && (!row.totp_secret || (await spendCode(env, row.totp_secret, field(form, "code"))))) {
      return redirect("/admin", { "set-cookie": await createSession(env, row.account_id) });
    }
  }
  const parts = row?.totp_secret ? "username, password and 2FA code" : "username and password";
  return signInPage(env, `that ${parts} didn't match. try again?`, 401);
}

// Checks a code from the app or a recovery code, and uses it up. Only reached
// with the right password or a session, so strangers can't fill the limit.
async function spendCode(env: Env, box: string, typed: string): Promise<boolean> {
  await limited(env.SIGNIN_LIMITER, "code:writer");
  const recovery = plainRecoveryCode(typed);
  if (recovery) {
    return Boolean(await env.BLOG_DB.prepare("DELETE FROM recovery_codes WHERE code_hash = ? RETURNING code_hash")
      .bind(await sha256(recovery)).first());
  }
  const seed = await openSeed(box, env.PASSWORD_PEPPER ?? "");
  const step = seed ? await matchStep(seed, typed.replace(/\s/g, ""), now()) : null;
  if (step === null) return false;
  return Boolean(await env.BLOG_DB.prepare("UPDATE sign_in SET totp_last_step = ? WHERE id = 1 AND totp_last_step < ? RETURNING id")
    .bind(step, step).first());
}

function setupPage(error?: string, status = 200, username = ""): Response {
  return adminPage("set up sign-in", `<form class="card editor" method="post" action="/admin/setup">
  <h1>set up sign-in</h1>
  ${error ? `<p class="notice error" role="alert">${escapeHtml(error)}</p>` : ""}
  <p>pick the username and password you'll write posts with. you need the setup code for this, and it only works once.</p>
  <label>setup code <input name="code" type="password" required maxlength="4096" autocomplete="off"></label>
  <label>username <input name="username" required maxlength="32" pattern="[A-Za-z0-9_\\-]{2,32}" autocomplete="username" value="${escapeHtml(username)}"></label>
  <label>password <small>(12 characters or more)</small> <input name="password" type="password" required minlength="12" maxlength="128" autocomplete="new-password"></label>
  <label>password again <input name="again" type="password" required minlength="12" maxlength="128" autocomplete="new-password"></label>
  <div class="actions"><button class="primary">save it</button></div>
</form>`, status);
}

function setupProblem(username: string, password: string, again: string): string | null {
  if (!USERNAME.test(username)) return "the username can only have a-z, 0-9, - and _, and needs 2 to 32 of them.";
  if (!isValidPassword(password)) return "the password needs 12 to 128 characters.";
  if (password !== again) return "those two passwords aren't the same. type them again?";
  return null;
}

// The writer's account: the owner row that's already there (it's the author
// of the old posts), or a new one.
async function writerAccount(env: Env, username: string): Promise<number> {
  const owner = await env.BLOG_DB.prepare("SELECT id FROM accounts WHERE role = 'owner' ORDER BY id LIMIT 1").first<{ id: number }>();
  if (owner) return owner.id;
  const made = await env.BLOG_DB.prepare(
    `INSERT INTO accounts (sso_subject, username, role, created_at) VALUES ('blog:owner', ?, 'owner', ?)
     ON CONFLICT (sso_subject) DO UPDATE SET username = excluded.username RETURNING id`,
  ).bind(username, now()).first<{ id: number }>();
  return made!.id;
}

async function setUp(request: Request, env: Env, url: URL): Promise<Response> {
  const setupHash = await openSetup(env, await signInRow(env));
  if (!setupHash || !isValidPepper(env.PASSWORD_PEPPER)) throw new HttpError(404, "nothing here.");
  if (request.method === "GET") return setupPage();
  const form = await readSignedOutForm(request, env, url);
  const username = field(form, "username").trim();
  const password = field(form, "password");
  if (!sameString(await sha256(field(form, "code").trim()), setupHash)) return setupPage("that setup code isn't right.", 403, username);
  const problem = setupProblem(username, password, field(form, "again"));
  if (problem) return setupPage(problem, 400, username);

  const { salt, hash } = await hashPassword(password, env.PASSWORD_PEPPER);
  const accountId = await writerAccount(env, username);
  // The WHERE makes a code work once, even for two people sending it together.
  const saved = await env.BLOG_DB.prepare(
    `INSERT INTO sign_in (id, account_id, username, password_salt, password_hash, setup_hash, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET account_id = excluded.account_id, username = excluded.username, password_salt = excluded.password_salt,
       password_hash = excluded.password_hash, setup_hash = excluded.setup_hash, updated_at = excluded.updated_at,
       totp_secret = NULL, totp_pending = NULL, totp_last_step = 0
     WHERE sign_in.setup_hash <> excluded.setup_hash RETURNING id`,
  ).bind(accountId, username, salt, hash, setupHash, now()).first();
  if (!saved) throw new HttpError(409, "that setup code was just used. sign in instead?");
  await env.BLOG_DB.prepare("UPDATE accounts SET username = ? WHERE id = ?").bind(username, accountId).run();
  await env.BLOG_DB.prepare("DELETE FROM recovery_codes").run();
  await env.BLOG_DB.prepare("DELETE FROM sessions").run();
  return redirect("/admin", { "set-cookie": await createSession(env, accountId) });
}

// ---- 2FA (optional) ----

const CODE_INPUT = `<input name="code" required maxlength="32" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false">`;

async function twoFactorPage(env: Env, session: Session, error?: string, status = 200): Promise<Response> {
  const on = Boolean((await signInRow(env))?.totp_secret);
  const left = (await env.BLOG_DB.prepare("SELECT COUNT(*) AS n FROM recovery_codes").first<{ n: number }>())?.n ?? 0;
  const body = on
    ? `<p>it's on ✓ you've got ${left} recovery ${left === 1 ? "code" : "codes"} left. want new ones? turn it off and on again.</p>
  <label>code from your app, or a recovery code ${CODE_INPUT}</label>
  <div class="actions"><button>turn 2FA off</button></div>`
    : `<p>it's off. turn it on and signing in also needs a code from an authenticator app on your phone.</p>
  <label>your password <input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
  <div class="actions"><button class="primary">turn 2FA on</button></div>`;
  return adminPage("2FA", `<form class="card editor" method="post" action="/admin/2fa/${on ? "off" : "start"}">
  <h1>2FA</h1>
  ${error ? `<p class="notice error" role="alert">${escapeHtml(error)}</p>` : ""}
  <input type="hidden" name="csrf" value="${session.csrf}">
  ${body}
</form>
<p class="back"><a href="/admin">← all posts</a></p>`, status);
}

function scanPage(session: Session, username: string, seed: string, error?: string, status = 200): Response {
  return adminPage("turn on 2FA", `<form class="card editor" method="post" action="/admin/2fa/confirm">
  <h1>turn on 2FA</h1>
  ${error ? `<p class="notice error" role="alert">${escapeHtml(error)}</p>` : ""}
  <input type="hidden" name="csrf" value="${session.csrf}">
  <p>scan this with your authenticator app:</p>
  ${qrSvg(otpauthUri(seed, SITE.name, username), "QR code for your authenticator app")}
  <p>can't scan it? type this in instead: <code>${seed}</code></p>
  <label>now the 6-digit code it shows ${CODE_INPUT}</label>
  <div class="actions"><button class="primary">turn it on</button></div>
</form>
<p class="back"><a href="/admin/2fa">← never mind</a></p>`, status);
}

async function startTwoFactor(env: Env, session: Session, form: FormData, row: SignInRow, pepper: string): Promise<Response> {
  if (row.totp_secret) return twoFactorPage(env, session, "2FA is already on.", 409);
  await limited(env.SIGNIN_LIMITER, "code:writer");
  const password = field(form, "password");
  if (!isValidPassword(password) || !(await verifyPassword(password, row.password_salt, row.password_hash, pepper))) {
    return twoFactorPage(env, session, "that password isn't right.", 401);
  }
  const seed = newSeed();
  await env.BLOG_DB.prepare("UPDATE sign_in SET totp_pending = ? WHERE id = 1 AND totp_secret IS NULL").bind(await sealSeed(seed, pepper)).run();
  return scanPage(session, row.username, seed);
}

async function confirmTwoFactor(env: Env, session: Session, form: FormData, row: SignInRow, pepper: string): Promise<Response> {
  const seed = row.totp_pending ? await openSeed(row.totp_pending, pepper) : null;
  if (!seed) return twoFactorPage(env, session, "start again from here, that setup is gone.", 400);
  await limited(env.SIGNIN_LIMITER, "code:writer");
  if ((await matchStep(seed, field(form, "code").replace(/\s/g, ""), now())) === null) {
    return scanPage(session, row.username, seed, "that code isn't right, so nothing changed. try the next one it shows?", 401);
  }
  // Only the seed the code was checked against goes live.
  const db = env.BLOG_DB;
  const on = await db.prepare(
    "UPDATE sign_in SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = 0 WHERE id = 1 AND totp_secret IS NULL AND totp_pending = ? RETURNING id",
  ).bind(row.totp_pending).first();
  if (!on) return twoFactorPage(env, session, "that setup already finished in another tab.", 409);
  const codes = newRecoveryCodes();
  const hashes = await Promise.all(codes.map((code) => sha256(plainRecoveryCode(code)!)));
  await db.prepare("DELETE FROM recovery_codes").run();
  await db.prepare(`INSERT INTO recovery_codes (code_hash) VALUES ${hashes.map(() => "(?)").join(", ")}`).bind(...hashes).run();
  await db.prepare("DELETE FROM sessions WHERE csrf <> ?").bind(session.csrf).run(); // every other sign-in
  return adminPage("2FA is on", `<section class="card">
  <h1>2FA is on!</h1>
  <p>save these recovery codes somewhere safe. if you lose your phone, each one gets you in once. you won't see them again after this page.</p>
  <ul class="codes">${codes.map((code) => `<li><code>${code}</code></li>`).join("")}</ul>
  <p><a class="button primary" href="/admin">saved them, back to the posts</a></p>
</section>`);
}

async function twoFactor(request: Request, env: Env, url: URL, session: Session, action: string): Promise<Response> {
  const form = await checkPost(request, url, session, env);
  const row = await signInRow(env);
  if (!row || !isValidPepper(env.PASSWORD_PEPPER)) throw new HttpError(503, "sign-in isn't switched on yet.");
  if (action === "start") return startTwoFactor(env, session, form, row, env.PASSWORD_PEPPER);
  if (action === "confirm") return confirmTwoFactor(env, session, form, row, env.PASSWORD_PEPPER);
  if (!row.totp_secret) return twoFactorPage(env, session, "2FA is already off.", 409);
  if (!(await spendCode(env, row.totp_secret, field(form, "code")))) {
    return twoFactorPage(env, session, "that code isn't right, so nothing changed.", 401);
  }
  await env.BLOG_DB.prepare("UPDATE sign_in SET totp_secret = NULL, totp_pending = NULL WHERE id = 1").run();
  await env.BLOG_DB.prepare("DELETE FROM recovery_codes").run();
  return redirect("/admin?done=2fa_off");
}

// ---- rebuilds ----

// Asks Workers Builds to rebuild the static site. Returns false when the
// hook isn't set up or didn't take the request, so the page can say so.
async function requestRebuild(env: Env): Promise<boolean> {
  if (!env.DEPLOY_HOOK_URL) return false;
  const last = await env.BLOG_DB.prepare("SELECT value FROM meta WHERE key = 'rebuild_requested_at'").first<{ value: string }>();
  if (last && now() - Number(last.value) < DOUBLE_SUBMIT_SECONDS) return true;
  try {
    const response = await fetch(env.DEPLOY_HOOK_URL, { method: "POST" });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  await env.BLOG_DB.prepare("INSERT INTO meta (key, value) VALUES ('rebuild_requested_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(String(now())).run();
  return true;
}

type LiveState = "live" | "rebuilding" | "stuck" | "hidden" | "leaving";

// Compares what readers see (the live markdown copy) with what's saved, so
// the list never claims a post is out when the rebuild failed.
async function liveState(env: Env, origin: string, post: PostRow): Promise<LiveState> {
  const response = await env.ASSETS.fetch(new Request(`${origin}/posts/${post.slug}/index.md`));
  const live = response.ok ? await response.text() : null;
  const recent = post.rebuild_requested_at !== null && now() - post.rebuild_requested_at < REBUILD_GRACE_SECONDS;
  if (post.status === "draft") return live === null ? "hidden" : recent ? "leaving" : "stuck";
  if (live === markdownCopy({ title: post.title, markdown: post.body })) return "live";
  return recent ? "rebuilding" : "stuck";
}

const STATE_LABEL: Record<LiveState, string> = {
  live: "live ✓",
  rebuilding: "rebuilding… (about a minute)",
  stuck: "didn't go out yet: retry the rebuild",
  hidden: "draft",
  leaving: "draft (coming off the site…)",
};

// ---- forms ----

interface PostInput {
  title: string;
  slug: string;
  summary: string;
  body: string;
}

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.replaceAll("\r\n", "\n") : "";
}

export function slugify(title: string): string {
  const slug = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, LIMITS.slug).replace(/-+$/, "");
  return slug || `post-${today()}`;
}

function readPost(form: FormData): PostInput {
  const title = field(form, "title").trim();
  const body = field(form, "body").trim();
  return {
    title,
    slug: field(form, "slug").trim().toLowerCase() || slugify(title),
    summary: field(form, "summary").trim().replace(/\s+/g, " "),
    body,
  };
}

function validate(input: PostInput): string | null {
  if (!input.title) return "your post needs a title!";
  if (input.title.length > LIMITS.title) return `keep the title under ${LIMITS.title} characters.`;
  if (input.summary.length > LIMITS.summary) return `keep the summary under ${LIMITS.summary} characters.`;
  if (!input.body) return "the post is empty! write something first :3";
  if (input.body.length > LIMITS.body) return "that post is too long for one page.";
  if (input.slug.length > LIMITS.slug || !SLUG.test(input.slug)) return "the link name can only have a-z, 0-9 and dashes.";
  return null;
}

function checkOrigin(request: Request, url: URL): void {
  if (request.headers.get("origin") !== url.origin) throw new HttpError(403, "that form came from somewhere else, so it was ignored.");
}

async function checkPost(request: Request, url: URL, session: Session, env: Env): Promise<FormData> {
  checkOrigin(request, url);
  const form = await request.formData();
  if (!sameString(field(form, "csrf"), session.csrf)) throw new HttpError(403, "that form went stale. reload the page and try again.");
  await limited(env.WRITE_LIMITER, `account:${session.account.id}`);
  return form;
}

function editor(session: Session, post: Partial<PostRow> & { id?: number }, input: PostInput, error?: string): string {
  const action = post.id ? `/admin/posts/${post.id}` : "/admin/posts";
  const published = post.status === "published";
  return `<form class="card editor" method="post" action="${action}">
  <h1>${post.id ? "edit post" : "new post"}</h1>
  ${error ? `<p class="notice error" role="alert">${escapeHtml(error)}</p>` : ""}
  <input type="hidden" name="csrf" value="${session.csrf}">
  <label>title <input name="title" required maxlength="${LIMITS.title}" value="${escapeHtml(input.title)}"></label>
  ${post.id
    ? `<p class="meta">link: /posts/${escapeHtml(post.slug ?? "")}/ (stays the same so old links keep working)</p>`
    : `<label>link name <small>(optional, made from the title if empty)</small>
    <input name="slug" maxlength="${LIMITS.slug}" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="${escapeHtml(input.slug)}"></label>`}
  <label>one-line summary <input name="summary" maxlength="${LIMITS.summary}" value="${escapeHtml(input.summary)}"></label>
  <label>post <small>(markdown)</small> <textarea name="body" rows="18" required>${escapeHtml(input.body)}</textarea></label>
  <div class="actions">
    <button name="do" value="preview">preview</button>
    <button name="do" value="draft">${published ? "unpublish (back to draft)" : "save draft"}</button>
    <button name="do" value="publish" class="primary">${published ? "update" : "publish"}</button>
  </div>
</form>
<p class="back"><a href="/admin">← all posts</a></p>`;
}

function previewPage(session: Session, post: Partial<PostRow>, input: PostInput): Response {
  const date = post.published_on ?? today();
  return adminPage(`preview: ${input.title || "untitled"}`, `<p class="notice">preview: this is how it'll look. nothing's saved yet!</p>
${postArticle({ title: input.title || "untitled", date, html: renderMarkdown(input.body) })}
${editor(session, post, input)}`);
}

const NOTICES: Record<string, string> = {
  published: "published! the blog is rebuilding. your post should appear in about a minute :3",
  saved: "draft saved.",
  unpublished: "back to draft. it comes off the site in about a minute.",
  deleted: "post deleted.",
  "2fa_off": "2FA is off now.",
  rebuilding: "rebuild started. give it about a minute.",
  rebuild_failed: "saved, but the rebuild didn't start. hit \"retry the rebuild\" in a bit.",
};

// ---- admin pages ----

async function listPage(env: Env, url: URL, session: Session): Promise<Response> {
  const { results } = await env.BLOG_DB.prepare(
    "SELECT id, slug, title, summary, body, status, published_on, rebuild_requested_at, updated_at FROM posts ORDER BY updated_at DESC",
  ).all<PostRow>();
  const states = await Promise.all(results.map((post) => liveState(env, url.origin, post)));
  const rows = results.map((post, i) => `<li><a href="/admin/posts/${post.id}">${escapeHtml(post.title)}</a>
    <span class="meta">${STATE_LABEL[states[i]]}${post.published_on ? ` · ${post.published_on}` : ""}</span></li>`).join("\n");
  const notice = NOTICES[url.searchParams.get("done") ?? ""];
  const anyStuck = states.includes("stuck");
  return adminPage("write", `<section class="card">
  <h1>hi ${escapeHtml(session.account.username)}!</h1>
  ${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ""}
  <p><a class="button primary" href="/admin/new">write a new post</a></p>
  ${rows ? `<ul class="admin-posts">${rows}</ul>` : "<p>no posts in here yet. hit write a new post up there to start the first one!</p>"}
  <div class="actions">
    ${anyStuck ? `<form method="post" action="/admin/rebuild"><input type="hidden" name="csrf" value="${session.csrf}"><button>retry the rebuild</button></form>` : ""}
    <a class="button" href="/admin/2fa">2FA</a>
    <form method="post" action="/admin/signout"><input type="hidden" name="csrf" value="${session.csrf}"><button>sign out</button></form>
  </div>
</section>`);
}

async function signInPage(env: Env, error?: string, status = 200): Promise<Response> {
  const row = await signInRow(env);
  const setupLink = (await openSetup(env, row)) ? `<p><a href="/admin/setup">got a setup code? use it here</a></p>` : "";
  const ready = row && isValidPepper(env.PASSWORD_PEPPER);
  return adminPage("sign in", `<section class="card">
  <h1>sign in</h1>
  <p>this corner's just for whoever writes the blog :3</p>
  ${error ? `<p class="notice error" role="alert">${escapeHtml(error)}</p>` : ""}
  ${ready ? `<form class="editor" method="post" action="/admin/signin">
    <label>username <input name="username" required maxlength="32" autocomplete="username"></label>
    <label>password <input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
    ${row.totp_secret ? `<label>2FA code <small>(or a recovery code)</small> ${CODE_INPUT}</label>` : ""}
    <div class="actions"><button class="primary">sign in</button></div>
  </form>` : setupLink ? "" : `<p class="notice">sign-in isn't switched on yet.</p>`}
  ${setupLink}
</section>`, status);
}

async function findPost(env: Env, id: string): Promise<PostRow> {
  const post = /^\d{1,12}$/.test(id)
    ? await env.BLOG_DB.prepare("SELECT * FROM posts WHERE id = ?").bind(Number(id)).first<PostRow>()
    : null;
  if (!post) throw new HttpError(404, "couldn't find that post.");
  return post;
}

// A new post's link name can't take one that's already on the site (repo
// posts live there without a D1 row).
async function slugTaken(env: Env, origin: string, slug: string): Promise<boolean> {
  if (await env.BLOG_DB.prepare("SELECT 1 FROM posts WHERE slug = ?").bind(slug).first()) return true;
  return (await env.ASSETS.fetch(new Request(`${origin}/posts/${slug}/index.md`))).ok;
}

async function savePost(request: Request, env: Env, url: URL, session: Session, id?: string): Promise<Response> {
  const form = await checkPost(request, url, session, env);
  const existing = id ? await findPost(env, id) : undefined;
  const input = readPost(form);
  if (existing) input.slug = existing.slug;
  const intent = field(form, "do");
  if (intent === "preview") return previewPage(session, existing ?? {}, input);
  const problem = validate(input) ?? (!existing && await slugTaken(env, url.origin, input.slug) ? "that link name is taken. pick another?" : null);
  if (problem) return adminPage("fix that post", editor(session, existing ?? {}, input, problem), 400);

  const status = intent === "publish" ? "published" : "draft";
  const publishedOn = status === "published" ? existing?.published_on ?? today() : existing?.published_on ?? null;
  const touchesSite = status === "published" || existing?.status === "published";
  const stamp = now();
  if (existing) {
    await env.BLOG_DB.prepare(
      "UPDATE posts SET title = ?, summary = ?, body = ?, status = ?, published_on = ?, updated_at = ?, rebuild_requested_at = CASE WHEN ? THEN ? ELSE rebuild_requested_at END WHERE id = ?",
    ).bind(input.title, input.summary, input.body, status, publishedOn, stamp, touchesSite ? 1 : 0, stamp, existing.id).run();
  } else {
    await env.BLOG_DB.prepare(
      "INSERT INTO posts (slug, title, summary, body, status, published_on, rebuild_requested_at, author_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(input.slug, input.title, input.summary, input.body, status, publishedOn, touchesSite ? stamp : null, session.account.id, stamp, stamp).run();
  }
  if (!touchesSite) return redirect("/admin?done=saved");
  if (!(await requestRebuild(env))) return redirect("/admin?done=rebuild_failed");
  return redirect(`/admin?done=${status === "published" ? "published" : "unpublished"}`);
}

async function deletePost(request: Request, env: Env, url: URL, session: Session, id: string): Promise<Response> {
  const form = await checkPost(request, url, session, env);
  const post = await findPost(env, id);
  if (field(form, "sure") !== "yes") throw new HttpError(400, "tick the box to confirm the delete.");
  await env.BLOG_DB.prepare("DELETE FROM posts WHERE id = ?").bind(post.id).run();
  if (post.status === "published" && !(await requestRebuild(env))) return redirect("/admin?done=rebuild_failed");
  return redirect("/admin?done=deleted");
}

function editPage(session: Session, post: PostRow): Response {
  const input = { title: post.title, slug: post.slug, summary: post.summary, body: post.body };
  return adminPage(`edit: ${post.title}`, `${editor(session, post, input)}
<form class="card danger" method="post" action="/admin/posts/${post.id}/delete">
  <input type="hidden" name="csrf" value="${session.csrf}">
  <label><input type="checkbox" name="sure" value="yes" required> yes, delete this post for good</label>
  <button>delete</button>
</form>`);
}

async function admin(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "") || "/admin";
  const method = request.method;
  if (path === "/admin/setup" && (method === "GET" || method === "POST")) return setUp(request, env, url);
  if (path === "/admin/signin" && method === "POST") return signIn(request, env, url);
  const session = await readSession(request, env);
  if (!session) {
    if (method !== "GET") throw new HttpError(401, "you got signed out. sign in again?");
    return signInPage(env);
  }
  if (method === "GET" && path === "/admin") return listPage(env, url, session);
  if (method === "GET" && path === "/admin/2fa") return twoFactorPage(env, session);
  if (method === "GET" && path === "/admin/new") {
    return adminPage("new post", editor(session, {}, { title: "", slug: "", summary: "", body: "" }));
  }
  const edit = /^\/admin\/posts\/(\d+)$/.exec(path);
  if (method === "GET" && edit) return editPage(session, await findPost(env, edit[1]));
  if (method === "POST") {
    if (path === "/admin/posts") return savePost(request, env, url, session);
    if (edit) return savePost(request, env, url, session, edit[1]);
    const del = /^\/admin\/posts\/(\d+)\/delete$/.exec(path);
    if (del) return deletePost(request, env, url, session, del[1]);
    const step = /^\/admin\/2fa\/(start|confirm|off)$/.exec(path);
    if (step) return twoFactor(request, env, url, session, step[1]);
    if (path === "/admin/rebuild") {
      await checkPost(request, url, session, env);
      return redirect(`/admin?done=${(await requestRebuild(env)) ? "rebuilding" : "rebuild_failed"}`);
    }
    if (path === "/admin/signout") {
      await checkPost(request, url, session, env);
      const token = readCookie(request, SESSION_COOKIE) ?? "";
      await env.BLOG_DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
      return redirect("/", { "set-cookie": CLEAR_COOKIE });
    }
  }
  throw new HttpError(404, "nothing here.");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return await admin(request, env, url);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof HttpError) {
        return adminPage("oops", `<section class="card"><h1>oops</h1><p>${escapeHtml(error.message)}</p><p><a href="/admin">back to the posts</a></p></section>`, error.status);
      }
      console.error("blog worker error", error);
      return adminPage("oops", `<section class="card"><h1>oops</h1><p>something broke on our side. try again in a bit?</p></section>`, 500);
    }
  },
};

export const _internals = { SITE, SESSION_COOKIE, sha256 };
