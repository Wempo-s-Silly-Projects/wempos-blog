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

// Who gets into /admin: one writer with a username and password, optional
// 2FA, and a setup code that makes (or resets) the lot.

import qrcode from "qrcode-generator";
import {
  checkPassword, hashPassword, isPassword, isPepper, isSetupCode, matchStep, newRecoveryCodes, newSeed,
  openSeed, otpauthUri, plainRecoveryCode, randomHex, sameString, sealSeed, sha256,
} from "./crypto.js";
import { HttpError, adminPage, csrfField, errorBox, field, limit, now, redirect } from "./http.js";
import { SITE, html } from "./site.js";

const COOKIE = "__Host-blog_session";
const COOKIE_FLAGS = "Path=/; HttpOnly; Secure; SameSite=Lax";
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const MAX_CODE_FAILURES = 50;
const USERNAME = /^[a-z0-9_-]{2,32}$/i;

export const readWriter = (env) => env.BLOG_DB.prepare("SELECT * FROM writer WHERE id = 1").first();
const storedPassword = (writer) => ({ salt: writer.password_salt, hash: writer.password_hash });
// One limit for every check that comes after the first right password,
// whatever address it's from.
const limitCodes = (env) => limit(env.SIGNIN_LIMITER, "code:writer");

// ---- sessions ----

function readCookie(request) {
  const cookies = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim());
  return cookies.find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? "";
}

export async function readSession(request, env) {
  const token = readCookie(request);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  return env.BLOG_DB.prepare("SELECT token_hash, csrf FROM writer_sessions WHERE token_hash = ? AND expires_at > ?")
    .bind(await sha256(token), now()).first();
}

// Only starts while the password and 2FA are still the ones that were just
// checked. Returns null when they changed in the meantime.
async function startSession(env, { password_hash: passwordHash, totp_secret: totpSecret }) {
  const token = randomHex(32);
  const results = await env.BLOG_DB.batch([
    env.BLOG_DB.prepare("DELETE FROM writer_sessions WHERE expires_at <= ?").bind(now()),
    env.BLOG_DB.prepare("INSERT INTO writer_sessions (token_hash, csrf, expires_at) SELECT ?, ?, ? FROM writer WHERE password_hash = ? AND totp_secret IS ? RETURNING token_hash")
      .bind(await sha256(token), randomHex(16), now() + SESSION_SECONDS, passwordHash, totpSecret),
  ]);
  if (results.at(-1).results.length === 0) return null;
  return redirect("/admin", { "set-cookie": `${COOKIE}=${token}; ${COOKIE_FLAGS}; Max-Age=${SESSION_SECONDS}` });
}

export async function signOut({ env, session }) {
  await env.BLOG_DB.prepare("DELETE FROM writer_sessions WHERE token_hash = ?").bind(session.token_hash).run();
  return redirect("/", { "set-cookie": `${COOKIE}=; ${COOKIE_FLAGS}; Max-Age=0` });
}

// ---- signing in ----

const CODE_INPUT = html`<input name="code" required maxlength="32" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false">`;

export async function signInPage({ env }, error, status = 200) {
  const writer = await readWriter(env);
  const canSetUp = Boolean(await openSetup(env));
  const canSignIn = Boolean(writer) && isPepper(env.PASSWORD_PEPPER);
  return adminPage("sign in", html`<section class="card">
  <h1>sign in</h1>
  <p>this corner's just for whoever writes the blog :3</p>
  ${errorBox(error)}
  ${canSignIn && html`<form class="editor" method="post" action="/admin/signin">
    <label>username <input name="username" required maxlength="32" autocomplete="username"></label>
    <label>password <input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
    ${writer.totp_secret && html`<label>2FA code <small>(or a recovery code)</small> ${CODE_INPUT}</label>`}
    <div class="actions"><button class="primary">sign in</button></div>
  </form>`}
  ${canSetUp && html`<p><a href="/admin/setup">got a setup code? use it here</a></p>`}
  ${!canSignIn && !canSetUp && html`<p class="notice">sign-in isn't switched on yet.</p>`}
</section>`, status);
}

async function signInFits(env, writer, form) {
  const password = field(form, "password");
  if (!writer || !isPassword(password)) return false;
  // The password is checked even when the name is wrong, so both take as long.
  const passwordFits = await checkPassword(password, storedPassword(writer), env.PASSWORD_PEPPER);
  const nameFits = field(form, "username").trim().toLowerCase() === writer.username.toLowerCase();
  if (!passwordFits || !nameFits) return false;
  return !writer.totp_secret || spendCode(env, writer, field(form, "code"));
}

export async function signIn(context) {
  const { env, form } = context;
  if (!isPepper(env.PASSWORD_PEPPER)) throw new HttpError(503, "sign-in isn't switched on yet.");
  const writer = await readWriter(env);
  const signedIn = await signInFits(env, writer, form) && await startSession(env, writer);
  if (signedIn) return signedIn;
  return signInPage(context, writer?.totp_secret
    ? "that username, password and 2FA code didn't match. try again? if your app's codes keep failing, use a recovery code."
    : "that username and password didn't match. try again?", 401);
}

// Checks a code from the app or a recovery code, and uses it up. After too
// many wrong app codes in a row only a recovery code works, so nobody can sit
// there guessing.
async function spendCode(env, writer, typed) {
  await limitCodes(env);
  const recovery = plainRecoveryCode(typed);
  if (recovery) {
    const used = await env.BLOG_DB.prepare("DELETE FROM recovery_codes WHERE code_hash = ? RETURNING code_hash")
      .bind(await sha256(recovery)).first();
    if (used) await env.BLOG_DB.prepare("UPDATE writer SET code_failures = 0 WHERE id = 1").run();
    return Boolean(used);
  }
  const seed = await openSeed(writer.totp_secret, env.PASSWORD_PEPPER);
  const step = seed && await matchStep(seed, typed.replace(/\s/g, ""), now());
  if (!step) {
    console.warn("right password, wrong 2FA code");
    await env.BLOG_DB.prepare("UPDATE writer SET code_failures = code_failures + 1 WHERE id = 1").run();
    return false;
  }
  return Boolean(await env.BLOG_DB.prepare(
    "UPDATE writer SET totp_last_step = ?, code_failures = 0 WHERE id = 1 AND totp_last_step < ? AND code_failures < ? RETURNING id",
  ).bind(step, step, MAX_CODE_FAILURES).first());
}

// ---- the setup code ----

// The hash of the code while it still works, or null. Each code works once.
async function openSetup(env) {
  const code = env.SETUP_SECRET?.trim();
  if (!isPepper(env.PASSWORD_PEPPER) || !isSetupCode(code)) return null;
  const hash = await sha256(code);
  const used = await env.BLOG_DB.prepare("SELECT 1 FROM used_setup_codes WHERE code_hash = ?").bind(hash).first();
  return used ? null : hash;
}

const setupForm = (username, error, status) => adminPage("set up sign-in", html`<form class="card editor" method="post" action="/admin/setup">
  <h1>set up sign-in</h1>
  ${errorBox(error)}
  <p>pick the username and password you'll write posts with. you need the setup code for this, and it only works once.</p>
  <label>setup code <input name="code" type="password" required maxlength="4096" autocomplete="off"></label>
  <label>username <input name="username" required maxlength="32" pattern="[A-Za-z0-9_\\-]{2,32}" autocomplete="username" value="${username}"></label>
  <label>password <small>(12 characters or more)</small> <input name="password" type="password" required minlength="12" maxlength="128" autocomplete="new-password"></label>
  <label>password again <input name="again" type="password" required minlength="12" maxlength="128" autocomplete="new-password"></label>
  <div class="actions"><button class="primary">save it</button></div>
</form>`, status);

export async function setupPage({ env }) {
  if (!(await openSetup(env))) throw new HttpError(404, "nothing here.");
  return setupForm("");
}

function setupProblem(username, password, again) {
  if (!USERNAME.test(username)) return "the username can only have a-z, 0-9, - and _, and needs 2 to 32 of them.";
  if (!isPassword(password)) return "the password needs 12 to 128 characters.";
  if (password !== again) return "those two passwords aren't the same. type them again?";
  return null;
}

export async function setUp({ env, form }) {
  const setupHash = await openSetup(env);
  if (!setupHash) throw new HttpError(404, "nothing here.");
  const username = field(form, "username").trim();
  const password = field(form, "password");
  if (!sameString(await sha256(field(form, "code").trim()), setupHash)) return setupForm(username, "that setup code isn't right.", 403);
  const problem = setupProblem(username, password, field(form, "again"));
  if (problem) return setupForm(username, problem, 400);

  const { salt, hash } = await hashPassword(password, env.PASSWORD_PEPPER);
  // All or nothing, and only for the first one to use this code: it signs
  // everyone out, clears 2FA and saves the new password.
  const unused = "NOT EXISTS (SELECT 1 FROM used_setup_codes WHERE code_hash = ?)";
  const results = await env.BLOG_DB.batch([
    env.BLOG_DB.prepare(`DELETE FROM writer_sessions WHERE ${unused}`).bind(setupHash),
    env.BLOG_DB.prepare(`DELETE FROM recovery_codes WHERE ${unused}`).bind(setupHash),
    env.BLOG_DB.prepare(
      `INSERT INTO writer (id, username, password_salt, password_hash, updated_at) SELECT 1, ?, ?, ?, ? WHERE ${unused}
       ON CONFLICT (id) DO UPDATE SET username = excluded.username, password_salt = excluded.password_salt,
         password_hash = excluded.password_hash, updated_at = excluded.updated_at,
         totp_secret = NULL, totp_pending = NULL, totp_last_step = 0, code_failures = 0`,
    ).bind(username, salt, hash, now(), setupHash),
    env.BLOG_DB.prepare("INSERT INTO used_setup_codes (code_hash) VALUES (?) ON CONFLICT DO NOTHING RETURNING code_hash").bind(setupHash),
  ]);
  const signedIn = results.at(-1).results.length > 0 && await startSession(env, { password_hash: hash, totp_secret: null });
  if (!signedIn) throw new HttpError(409, "that setup code was just used. sign in instead?");
  return signedIn;
}

// ---- 2FA ----

export async function twoFactorPage({ env, session }, error, status = 200) {
  const isOn = Boolean((await readWriter(env))?.totp_secret);
  const { left } = await env.BLOG_DB.prepare("SELECT COUNT(*) AS left FROM recovery_codes").first();
  return adminPage("2FA", html`<form class="card editor" method="post" action="/admin/2fa/${isOn ? "off" : "start"}">
  <h1>2FA</h1>
  ${errorBox(error)}
  ${csrfField(session)}
  ${isOn
    ? html`<p>it's on ✓ you've got ${left} recovery ${left === 1 ? "code" : "codes"} left. want new ones? turn it off and on again.</p>
  <label>code from your app, or a recovery code ${CODE_INPUT}</label>
  <div class="actions"><button>turn 2FA off</button></div>`
    : html`<p>it's off. turn it on and signing in also needs a code from an authenticator app on your phone.</p>
  <label>your password <input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
  <div class="actions"><button class="primary">turn 2FA on</button></div>`}
</form>
<p class="back"><a href="/admin">← all posts</a></p>`, status);
}

// Drawn here, so the seed never goes to a picture service and the page
// needs no script.
function qrCode(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const margin = 4;
  const modules = [...Array(qr.getModuleCount()).keys()];
  const size = modules.length + margin * 2;
  const path = modules.flatMap((row) => modules
    .filter((column) => qr.isDark(row, column))
    .map((column) => `M${column + margin} ${row + margin}h1v1h-1z`)).join("");
  return html`<svg class="qr" viewBox="0 0 ${size} ${size}" role="img" aria-label="QR code for your authenticator app"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

// Without a seed it only asks for the code: the QR code is shown once, right
// after the password.
const scanPage = ({ session, writer, seed, error, status }) => adminPage("turn on 2FA", html`<form class="card editor" method="post" action="/admin/2fa/confirm">
  <h1>turn on 2FA</h1>
  ${errorBox(error)}
  ${csrfField(session)}
  ${seed && html`<p>scan this with your authenticator app:</p>
  ${qrCode(otpauthUri(seed, SITE.name, writer.username))}
  <p>can't scan it? type this in instead: <code>${seed}</code></p>`}
  <label>now the 6-digit code it shows ${CODE_INPUT}</label>
  <div class="actions"><button class="primary">turn it on</button></div>
</form>
<p class="back"><a href="/admin/2fa">← start over</a></p>`, status);

async function writerForTwoFactor(env) {
  const writer = await readWriter(env);
  if (!writer || !isPepper(env.PASSWORD_PEPPER)) throw new HttpError(503, "sign-in isn't switched on yet.");
  return writer;
}

export async function startTwoFactor(context) {
  const { env, form, session } = context;
  const writer = await writerForTwoFactor(env);
  if (writer.totp_secret) return twoFactorPage(context, "2FA is already on.", 409);
  await limitCodes(env);
  const password = field(form, "password");
  if (!isPassword(password) || !(await checkPassword(password, storedPassword(writer), env.PASSWORD_PEPPER))) {
    return twoFactorPage(context, "that password isn't right.", 401);
  }
  const seed = newSeed();
  await env.BLOG_DB.prepare("UPDATE writer SET totp_pending = ? WHERE id = 1 AND totp_secret IS NULL")
    .bind(await sealSeed(seed, env.PASSWORD_PEPPER)).run();
  return scanPage({ session, writer, seed });
}

export async function confirmTwoFactor(context) {
  const { env, session, form } = context;
  const writer = await writerForTwoFactor(env);
  const pending = writer.totp_pending;
  const seed = pending && await openSeed(pending, env.PASSWORD_PEPPER);
  if (!seed) return twoFactorPage(context, "start again from here, that setup is gone.", 400);
  await limitCodes(env);
  const step = await matchStep(seed, field(form, "code").replace(/\s/g, ""), now());
  if (!step) return scanPage({ session, error: "that code isn't right, so nothing changed. try the next one your app shows?", status: 401 });

  // All or nothing, and only while the seed this code was checked against is
  // still the one waiting: new recovery codes, every other sign-in ends, 2FA on.
  const codes = newRecoveryCodes();
  const hashes = await Promise.all(codes.map((code) => sha256(plainRecoveryCode(code))));
  const waiting = "EXISTS (SELECT 1 FROM writer WHERE totp_pending = ?)";
  const results = await env.BLOG_DB.batch([
    env.BLOG_DB.prepare(`DELETE FROM recovery_codes WHERE ${waiting}`).bind(pending),
    env.BLOG_DB.prepare(`INSERT INTO recovery_codes (code_hash) SELECT value FROM json_each(?) WHERE ${waiting}`).bind(JSON.stringify(hashes), pending),
    env.BLOG_DB.prepare(`DELETE FROM writer_sessions WHERE token_hash <> ? AND ${waiting}`).bind(session.token_hash, pending),
    env.BLOG_DB.prepare("UPDATE writer SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = ?, code_failures = 0 WHERE totp_pending = ? RETURNING id").bind(step, pending),
  ]);
  if (results.at(-1).results.length === 0) return twoFactorPage(context, "that setup already finished in another tab.", 409);
  return adminPage("2FA is on", html`<section class="card">
  <h1>2FA is on!</h1>
  <p>save these recovery codes somewhere safe. if you lose your phone, each one gets you in once. you won't see them again after this page.</p>
  <ul class="codes">${codes.map((code) => html`<li><code>${code}</code></li>`)}</ul>
  <p><a class="button primary" href="/admin">saved them, back to the posts</a></p>
</section>`);
}

export async function stopTwoFactor(context) {
  const { env, form } = context;
  const writer = await writerForTwoFactor(env);
  if (!writer.totp_secret) return twoFactorPage(context, "2FA is already off.", 409);
  if (!(await spendCode(env, writer, field(form, "code")))) {
    return twoFactorPage(context, "that code isn't right, so nothing changed.", 401);
  }
  await env.BLOG_DB.batch([
    env.BLOG_DB.prepare("UPDATE writer SET totp_secret = NULL, totp_pending = NULL WHERE id = 1"),
    env.BLOG_DB.prepare("DELETE FROM recovery_codes"),
  ]);
  return redirect("/admin?done=2fa_off");
}
