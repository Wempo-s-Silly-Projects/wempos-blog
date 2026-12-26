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

// The security building blocks: hashes, the password, authenticator codes
// and recovery codes. All of it is Web Crypto. The formats match the forum's
// (api/core/passwords.ts, totp.ts and totp-secret-box.ts there).

const encoder = new TextEncoder();

const toHex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (text) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const randomBytes = (size) => crypto.getRandomValues(new Uint8Array(size));
export const randomHex = (size) => toHex(randomBytes(size));
export const sha256 = async (text) => toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

// Takes the same time wherever the first difference is.
export function sameString(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function hmac(hash, key, data) {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, data);
}

// ---- the password ----
// HMAC with the PASSWORD_PEPPER secret, then PBKDF2. The rounds are the
// forum's, picked to fit the Free plan's CPU time.

const ROUNDS = 30_000;

export const isPassword = (value) => value.length >= 12 && value.length <= 128;
export const isPepper = (value) => typeof value === "string" && value.length >= 32 && value.length <= 256;

async function derive(password, salt, pepper) {
  const peppered = await hmac("SHA-256", encoder.encode(pepper), encoder.encode(password));
  const key = await crypto.subtle.importKey("raw", peppered, "PBKDF2", false, ["deriveBits"]);
  return toHex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromHex(salt), iterations: ROUNDS, hash: "SHA-256" }, key, 256));
}

export async function hashPassword(password, pepper) {
  const salt = randomHex(16);
  return { salt, hash: await derive(password, salt, pepper) };
}
export const checkPassword = async (password, { salt, hash }, pepper) => sameString(await derive(password, salt, pepper), hash);

// ---- the setup code ----
// Whoever types it first owns the blog, so one that's easy to guess doesn't
// count: too few different characters, a repeated bit, counting, or sliding
// along the keyboard.

const KEYBOARD = "qwertyuiopasdfghjklzxcvbnm 1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p"; // rows, then columns
const MIN_VARIETY = 8;
const MIN_REPEATED_LETTERS = 16;
const MAX_NEIGHBOURS = 0.7;

function repeats(text) {
  for (let period = 1; period <= text.length / 2; period++) {
    if (text.startsWith(text.slice(period))) return true;
  }
  return false;
}
const areNeighbours = (a, b) =>
  Math.abs(a.codePointAt(0) - b.codePointAt(0)) <= 1 || KEYBOARD.includes(a + b) || KEYBOARD.includes(b + a);
const countNeighbours = (chars, gap) => chars.slice(gap).filter((char, i) => areNeighbours(chars[i], char)).length;

export function isSetupCode(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 4096) return false;
  const text = value.toLowerCase();
  const chars = [...text];
  const letters = text.replace(/\d+/g, "");
  if (new Set(chars).size < MIN_VARIETY || repeats(text)) return false;
  if (letters.length >= MIN_REPEATED_LETTERS && repeats(letters)) return false;
  return Math.max(countNeighbours(chars, 1), countNeighbours(chars, 2)) <= chars.length * MAX_NEIGHBOURS;
}

// ---- authenticator codes (RFC 6238) ----

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;

// 32 letters divide a byte's 256 values evenly, so every letter is as likely.
const randomBase32 = (size) => Array.from(randomBytes(size), (byte) => BASE32[byte & 31]).join("");
export const newSeed = () => randomBase32(32); // 160 bits, RFC 4226's size

function seedBytes(seed) {
  const bits = [...seed].map((char) => BASE32.indexOf(char).toString(2).padStart(5, "0")).join("");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) => parseInt(byte, 2));
}

async function codeAt(seed, step) {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const digest = new DataView(await hmac("SHA-1", seedBytes(seed), counter.buffer));
  const offset = digest.getUint8(digest.byteLength - 1) & 15;
  return String((digest.getUint32(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// The 30-second step a code belongs to (a phone may be one step off), or
// null. The caller remembers the step, so a code works once.
export async function matchStep(seed, code, seconds) {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(seconds / STEP_SECONDS);
  for (const step of [current - 1, current, current + 1]) {
    if (sameString(await codeAt(seed, step), code)) return step;
  }
  return null;
}

export function otpauthUri(seed, issuer, account) {
  const name = encodeURIComponent(issuer);
  return `otpauth://totp/${name}:${encodeURIComponent(account)}?secret=${seed}&issuer=${name}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}

// ---- the seed, locked with a key made from the pepper ----
// Stored as "tsb1." + hex(iv + AES-GCM ciphertext), so the database alone
// can't make codes.

const BOX_PREFIX = "tsb1.";
const IV_BYTES = 12;
const boxCipher = (iv) => ({ name: "AES-GCM", iv, additionalData: encoder.encode("blog-writer:1") });

async function boxKey(pepper) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(pepper), "HKDF", false, ["deriveKey"]);
  const info = encoder.encode("wempos-blog totp-secret v1");
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function sealSeed(seed, pepper) {
  const iv = randomBytes(IV_BYTES);
  return BOX_PREFIX + toHex(iv) + toHex(await crypto.subtle.encrypt(boxCipher(iv), await boxKey(pepper), encoder.encode(seed)));
}

// Null when it won't open (a changed pepper, a damaged row): the caller
// treats that as a wrong code.
export async function openSeed(box, pepper) {
  if (!box.startsWith(BOX_PREFIX)) return null;
  const bytes = fromHex(box.slice(BOX_PREFIX.length));
  try {
    const plain = await crypto.subtle.decrypt(boxCipher(bytes.slice(0, IV_BYTES)), await boxKey(pepper), bytes.slice(IV_BYTES));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

// ---- recovery codes: 10 letters, shown as K7QXM-2RTZA ----

export const newRecoveryCodes = () => Array.from({ length: 10 }, () => randomBase32(10).replace(/^.{5}/, "$&-"));
export function plainRecoveryCode(typed) {
  const code = typed.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z2-7]{10}$/.test(code) ? code : null;
}
