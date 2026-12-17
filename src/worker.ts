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

// The blog's Worker. It only runs for "/" (to catch Wempo Accounts' ?wt=
// sign-in ticket) and /admin; every other path is a static file served for
// free (wrangler.jsonc run_worker_first). /admin is where employees (Wempo
// Accounts owner/admin) write posts into the blog's D1. Publishing asks
// Workers Builds to rebuild the static site, so readers never cost a Worker
// request. Pages are plain forms: no client JavaScript anywhere.

import { SITE, escapeHtml, markdownCopy, page, postArticle, renderMarkdown } from "./html.ts";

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
  ACCOUNTS_WORKER?: FetcherLike;
  ACCOUNTS_ORIGIN?: string;
  RELAY_TOKEN?: string;
  RELAY_WORKER_NAME?: string;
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
const EMPLOYEE_ROLES = new Set(["owner", "admin"]);
const LIMITS = { title: 150, summary: 300, body: 100_000, slug: 80 } as const;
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

function hex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
const randomHex = (size: number): string => hex(crypto.getRandomValues(new Uint8Array(size)));
async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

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

// ---- Wempo Accounts sign-in (same handshake as Wempo Chat) ----

const ssoReady = (env: Env): boolean => Boolean(env.ACCOUNTS_ORIGIN && env.RELAY_TOKEN && env.ACCOUNTS_WORKER);

interface Employee {
  userId: number;
  username: string;
  role: string;
}

async function redeemTicket(env: Env, code: string): Promise<Employee | null> {
  try {
    const response = await env.ACCOUNTS_WORKER!.fetch(new Request("https://sso.internal/api/sso/redeem", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-relay-token": env.RELAY_TOKEN!,
        "x-relay-worker": env.RELAY_WORKER_NAME || "wempos-blog",
      },
      body: JSON.stringify({ code }),
    }));
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<Employee> | null;
    if (!body || !Number.isSafeInteger(body.userId) || (body.userId as number) < 1) return null;
    if (typeof body.username !== "string" || typeof body.role !== "string") return null;
    return body as Employee;
  } catch {
    return null;
  }
}

async function signIn(request: Request, env: Env, ticket: string): Promise<Response> {
  if (!ssoReady(env)) throw new HttpError(503, "Wempo Accounts sign-in isn't switched on here yet.");
  await limited(env.SIGNIN_LIMITER, request.headers.get("cf-connecting-ip") ?? "unknown");
  const employee = /^[0-9a-f]{64}$/i.test(ticket) ? await redeemTicket(env, ticket.toLowerCase()) : null;
  if (!employee) throw new HttpError(401, "that sign-in link expired. sign in again?");
  const subject = `wempo-accounts:${employee.userId}`;
  const db = env.BLOG_DB;
  const existing = await db.prepare("SELECT id FROM accounts WHERE sso_subject = ?").bind(subject).first<{ id: number }>();
  if (!EMPLOYEE_ROLES.has(employee.role)) {
    // Wempo Accounts is the truth: someone who stopped being staff loses access.
    if (existing) await db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(existing.id).run();
    throw new HttpError(403, "this corner's just for the forum crew. if you're on the team, ask Wempo to check your role!");
  }
  let accountId = existing?.id;
  if (accountId) {
    await db.prepare("UPDATE accounts SET username = ?, role = ? WHERE id = ?").bind(employee.username.slice(0, 64), employee.role, accountId).run();
  } else {
    await db.prepare("INSERT INTO accounts (sso_subject, username, role, created_at) VALUES (?, ?, ?, ?)")
      .bind(subject, employee.username.slice(0, 64), employee.role, now()).run();
    accountId = (await db.prepare("SELECT id FROM accounts WHERE sso_subject = ?").bind(subject).first<{ id: number }>())!.id;
  }
  return redirect("/admin", { "set-cookie": await createSession(env, accountId) });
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

async function checkPost(request: Request, url: URL, session: Session, env: Env): Promise<FormData> {
  const origin = request.headers.get("origin");
  if (origin !== url.origin) throw new HttpError(403, "that form came from somewhere else, so it was ignored.");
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
  ${rows ? `<ul class="admin-posts">${rows}</ul>` : "<p>no posts in here yet. the ones in the repo's posts/ folder don't show up here.</p>"}
  <div class="actions">
    ${anyStuck ? `<form method="post" action="/admin/rebuild"><input type="hidden" name="csrf" value="${session.csrf}"><button>retry the rebuild</button></form>` : ""}
    <form method="post" action="/admin/signout"><input type="hidden" name="csrf" value="${session.csrf}"><button>sign out</button></form>
  </div>
</section>`);
}

function signInPage(env: Env, url: URL): Response {
  const link = ssoReady(env) ? `${env.ACCOUNTS_ORIGIN}/?return=${encodeURIComponent(url.origin)}` : null;
  return adminPage("sign in", `<section class="card">
  <h1>sign in</h1>
  <p>this corner's just for the forum crew. sign in with Wempo Accounts to write posts :3</p>
  ${link ? `<p><a class="button primary" href="${escapeHtml(link)}">sign in with Wempo Accounts</a></p>` : "<p class=\"notice\">sign-in isn't switched on yet.</p>"}
</section>`);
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
  const session = await readSession(request, env);
  const path = url.pathname.replace(/\/+$/, "") || "/admin";
  const method = request.method;
  if (!session) {
    if (method !== "GET") throw new HttpError(401, "you got signed out. sign in again?");
    return signInPage(env, url);
  }
  if (method === "GET" && path === "/admin") return listPage(env, url, session);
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
      if (url.pathname === "/" && request.method === "GET" && url.searchParams.has("wt")) {
        return await signIn(request, env, url.searchParams.get("wt") ?? "");
      }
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
