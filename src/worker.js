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
// file, served for free (run_worker_first in wrangler.jsonc). /admin is where
// Wempo writes posts into the blog's D1. Publishing asks Workers Builds to
// rebuild the static site, so readers never cost a Worker request. The pages
// are plain forms with no JavaScript in them.

import { sameString } from "./crypto.js";
import { HttpError, adminPage, csrfField, errorBox, field, limit, now, redirect, visitorKey } from "./http.js";
import {
  confirmTwoFactor, readSession, readWriter, setUp, setupPage, signIn, signInPage, signOut, startTwoFactor, stopTwoFactor, twoFactorPage,
} from "./signin.js";
import { fingerprint, html, postArticle } from "./site.js";

const REBUILD_GRACE_SECONDS = 10 * 60; // a rebuild normally lands in about a minute
const LIMITS = { title: 150, slug: 80, summary: 300, body: 100_000 };
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const today = () => new Date().toISOString().slice(0, 10);

// ---- the list ----

const NOTICES = {
  published: "published! the blog is rebuilding. your post should appear in about a minute :3",
  saved: "draft saved.",
  unpublished: "back to draft. it comes off the site in about a minute.",
  deleted: "post deleted.",
  "2fa_off": "2FA is off now.",
  rebuilding: "rebuild started. give it about a minute.",
  rebuild_failed: "the rebuild didn't start, so readers still see the old version. your changes are safe! hit \"rebuild the site\" in a bit.",
};

// What readers have right now: slug → fingerprint, written by the last build.
async function readLive({ env, url }) {
  const response = await env.ASSETS.fetch(new Request(`${url.origin}/live.json`));
  return new Map(response.ok ? Object.entries(await response.json()) : []);
}

async function stateLabel(post, live) {
  const isRebuilding = now() - (post.rebuild_requested_at ?? 0) < REBUILD_GRACE_SECONDS;
  if (post.status === "draft") {
    if (!live.has(post.slug)) return "draft";
    return isRebuilding ? "draft (coming off the site…)" : "draft, but still on the site: hit rebuild the site";
  }
  if (live.get(post.slug) === await fingerprint(post)) return "live ✓";
  return isRebuilding ? "rebuilding… (about a minute)" : "didn't go out yet: hit rebuild the site";
}

async function listPage(context) {
  const { env, url, session } = context;
  const { results: posts } = await env.BLOG_DB.prepare("SELECT * FROM posts ORDER BY updated_at DESC, id DESC").all();
  const [writer, live] = await Promise.all([readWriter(env), readLive(context)]);
  const rows = await Promise.all(posts.map(async (post) => html`<li><a href="/admin/posts/${post.id}">${post.title}</a>
    <span class="meta">${await stateLabel(post, live)}${post.published_on && ` · ${post.published_on}`}</span></li>
`));
  const done = url.searchParams.get("done");
  return adminPage("write", html`<section class="card">
  <h1>hi ${writer?.username}!</h1>
  ${Object.hasOwn(NOTICES, done) && html`<p class="notice" role="status">${NOTICES[done]}</p>`}
  <p><a class="button primary" href="/admin/new">write a new post</a></p>
  ${rows.length ? html`<ul class="admin-posts">${rows}</ul>` : html`<p>no posts in here yet. hit write a new post up there to start the first one!</p>`}
  <div class="actions">
    <form method="post" action="/admin/rebuild">${csrfField(session)}<button>rebuild the site</button></form>
    <a class="button" href="/admin/2fa">2FA</a>
    <form method="post" action="/admin/signout">${csrfField(session)}<button>sign out</button></form>
  </div>
</section>`);
}

// ---- rebuilds ----

// Asks Workers Builds for a fresh site and goes back to the list. Every post
// goes out with it, so they're all stamped; when it doesn't start, none are.
async function rebuild({ env }, done) {
  const response = env.DEPLOY_HOOK_URL && await fetch(env.DEPLOY_HOOK_URL, { method: "POST" }).catch((error) => {
    console.error("couldn't reach the deploy hook:", error.name); // not the message: it could hold the secret URL
  });
  if (!response?.ok) return redirect("/admin?done=rebuild_failed");
  await env.BLOG_DB.prepare("UPDATE posts SET rebuild_requested_at = ?").bind(now()).run();
  return redirect(`/admin?done=${done}`);
}

// ---- writing ----

export function slugify(title) {
  const slug = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, LIMITS.slug).replace(/-$/, "");
  return slug || `post-${today()}`;
}

function readPost(form) {
  const title = field(form, "title").trim();
  return {
    title,
    slug: field(form, "slug").trim().toLowerCase() || slugify(title),
    summary: field(form, "summary").trim().replace(/\s+/g, " "),
    body: field(form, "body").trim(),
  };
}

function postProblem({ title, slug, summary, body }) {
  if (!title) return "your post needs a title!";
  if (title.length > LIMITS.title) return `keep the title under ${LIMITS.title} characters.`;
  if (summary.length > LIMITS.summary) return `keep the summary under ${LIMITS.summary} characters.`;
  if (!body) return "the post is empty! write something first :3";
  if (body.length > LIMITS.body) return "that post is too long for one page.";
  if (slug.length > LIMITS.slug || !SLUG.test(slug)) return "the link name can only have a-z, 0-9 and dashes.";
  return null;
}

async function findPost({ env }, id) {
  const post = await env.BLOG_DB.prepare("SELECT * FROM posts WHERE id = ?").bind(Number(id)).first();
  if (!post) throw new HttpError(404, "couldn't find that post.");
  return post;
}

// `saved` is the post in the database (null for a new one), `input` is what
// the form should show.
function editor({ session }, saved, input, error) {
  const isPublished = saved?.status === "published";
  return html`<form class="card editor" method="post" action="/admin/posts${saved && `/${saved.id}`}">
  <h1>${saved ? "edit post" : "new post"}</h1>
  ${errorBox(error)}
  ${csrfField(session)}
  <label>title <input name="title" required maxlength="${LIMITS.title}" value="${input?.title}"></label>
  ${saved
    ? html`<p class="meta">link: /posts/${saved.slug}/ (stays the same so old links keep working)</p>`
    : html`<label>link name <small>(optional, made from the title if empty)</small>
    <input name="slug" maxlength="${LIMITS.slug}" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="${input?.slug}"></label>`}
  <label>one-line summary <input name="summary" maxlength="${LIMITS.summary}" value="${input?.summary}"></label>
  <label>post <small>(markdown)</small> <textarea name="body" rows="18" required>
${input?.body}</textarea></label>
  <div class="actions">
    <button name="do" value="preview">preview</button>
    <button name="do" value="draft">${isPublished ? "unpublish (back to draft)" : "save draft"}</button>
    <button name="do" value="publish" class="primary">${isPublished ? "update" : "publish"}</button>
  </div>
</form>
<p class="back"><a href="/admin">← all posts</a></p>`;
}

const newPage = (context) => adminPage("new post", editor(context, null));

async function editPage(context, id) {
  const post = await findPost(context, id);
  return adminPage(`edit: ${post.title}`, html`${editor(context, post, post)}
<form class="card danger" method="post" action="/admin/posts/${post.id}/delete">
  ${csrfField(context.session)}
  <label><input type="checkbox" name="sure" value="yes" required> yes, delete this post for good</label>
  <button>delete</button>
</form>`);
}

function previewPage(context, saved, input) {
  const title = input.title || "untitled";
  const article = postArticle({ title, published_on: saved?.published_on ?? today(), body: input.body });
  return adminPage(`preview: ${title}`, html`<p class="notice">preview: this is how it'll look. nothing's saved yet!</p>
${article}
${editor(context, saved, input)}`);
}

// Returns false when a new post's link name is already taken.
async function store(db, saved, post) {
  if (saved) {
    await db.prepare(
      "UPDATE posts SET title = ?, summary = ?, body = ?, status = ?, published_on = ?, rebuild_requested_at = NULL, updated_at = ? WHERE id = ?",
    ).bind(post.title, post.summary, post.body, post.status, post.published_on, now(), saved.id).run();
    return true;
  }
  return Boolean(await db.prepare(
    `INSERT INTO posts (slug, title, summary, body, status, published_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (slug) DO NOTHING RETURNING id`,
  ).bind(post.slug, post.title, post.summary, post.body, post.status, post.published_on, now(), now()).first());
}

async function savePost(context, id) {
  const { env, form } = context;
  const saved = id ? await findPost(context, id) : null;
  const typed = readPost(form);
  const input = saved ? { ...typed, slug: saved.slug } : typed;
  const wish = field(form, "do");
  if (wish === "preview") return previewPage(context, saved, input);
  const refuse = (problem) => adminPage("fix that post", editor(context, saved, input, problem), 400);
  const problem = postProblem(input);
  if (problem) return refuse(problem);

  const status = wish === "publish" ? "published" : "draft";
  const publishedOn = saved?.published_on ?? (status === "published" ? today() : null); // the first date sticks
  if (!(await store(env.BLOG_DB, saved, { ...input, status, published_on: publishedOn }))) {
    return refuse("that link name is taken. pick another?");
  }
  if (status === "published") return rebuild(context, "published");
  return saved?.status === "published" ? rebuild(context, "unpublished") : redirect("/admin?done=saved");
}

async function deletePost(context, id) {
  const post = await findPost(context, id);
  if (field(context.form, "sure") !== "yes") throw new HttpError(400, "tick the box to confirm the delete.");
  await context.env.BLOG_DB.prepare("DELETE FROM posts WHERE id = ?").bind(post.id).run();
  return post.status === "published" ? rebuild(context, "deleted") : redirect("/admin?done=deleted");
}

// ---- routes ----

// Anyone can ask for these. Everything else needs a session.
const OPEN_ROUTES = [
  ["GET", /^\/admin\/setup$/, setupPage],
  ["POST", /^\/admin\/setup$/, setUp],
  ["POST", /^\/admin\/signin$/, signIn],
];
const WRITER_ROUTES = [
  ["GET", /^\/admin$/, listPage],
  ["GET", /^\/admin\/new$/, newPage],
  ["GET", /^\/admin\/posts\/(\d{1,12})$/, editPage],
  ["GET", /^\/admin\/2fa$/, (context) => twoFactorPage(context)],
  ["POST", /^\/admin\/posts$/, savePost],
  ["POST", /^\/admin\/posts\/(\d{1,12})$/, savePost],
  ["POST", /^\/admin\/posts\/(\d{1,12})\/delete$/, deletePost],
  ["POST", /^\/admin\/rebuild$/, (context) => rebuild(context, "rebuilding")],
  ["POST", /^\/admin\/2fa\/start$/, startTwoFactor],
  ["POST", /^\/admin\/2fa\/confirm$/, confirmTwoFactor],
  ["POST", /^\/admin\/2fa\/off$/, stopTwoFactor],
  ["POST", /^\/admin\/signout$/, signOut],
];

function findRoute(routes, method, path) {
  for (const [routeMethod, pattern, handler] of routes) {
    const match = routeMethod === method && pattern.exec(path);
    if (match) return { handler, id: match[1] };
  }
  return null;
}

// Every form comes through here before its handler runs: it has to be from
// our own pages, inside the rate limit and, once signed in, carry the
// session's token.
async function readForm({ request, env, url, session }) {
  if (request.headers.get("origin") !== url.origin) throw new HttpError(403, "that form came from somewhere else, so it was ignored.");
  await (session ? limit(env.WRITE_LIMITER, "writer") : limit(env.SIGNIN_LIMITER, visitorKey(request)));
  const form = await request.formData().catch(() => {
    throw new HttpError(400, "that form didn't come through right. try again?");
  });
  if (session && !sameString(field(form, "csrf"), session.csrf)) throw new HttpError(403, "that form went stale. reload the page and try again.");
  return form;
}

async function admin(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method === "HEAD" ? "GET" : request.method;
  const openRoute = findRoute(OPEN_ROUTES, method, path);
  const session = openRoute ? null : await readSession(request, env);
  if (!openRoute && !session) {
    if (method === "GET") return signInPage({ env });
    throw new HttpError(401, "you got signed out. sign in again?");
  }
  const route = openRoute ?? findRoute(WRITER_ROUTES, method, path);
  if (!route) throw new HttpError(404, "nothing here.");
  const context = { request, env, url, session };
  const form = method === "POST" ? await readForm(context) : null;
  return route.handler({ ...context, form }, route.id);
}

const oops = (message, status) => adminPage("oops", html`<section class="card"><h1>oops</h1><p>${message}</p><p><a href="/admin">back to the posts</a></p></section>`, status);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!/^\/admin(\/|$)/.test(url.pathname)) return env.ASSETS.fetch(request);
    try {
      return await admin(request, env, url);
    } catch (error) {
      if (error instanceof HttpError) return oops(error.message, error.status);
      console.error("blog worker error", error);
      return oops("something broke on our side. try again in a bit?", 500);
    }
  },
};
