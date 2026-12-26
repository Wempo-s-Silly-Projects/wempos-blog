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

// Password code, ported from the forum's api/core/passwords.ts: an
// HMAC-SHA-256 pepper (the PASSWORD_PEPPER secret), then PBKDF2-SHA-256.
// The rounds match the forum's newer hash, picked to fit the Free plan's CPU.

const ROUNDS = 30_000;
const SALT_HEX = /^[0-9a-f]{32}$/;
const HASH_HEX = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
export const randomHex = (size: number): string => hex(crypto.getRandomValues(new Uint8Array(size)));
export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const isValidPassword = (value: string): boolean => value.length >= 12 && value.length <= 128;
export const isValidPepper = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 32 && value.length <= 256;

// Whoever types the setup code first owns the blog, so a code anybody would
// try won't do: a few characters, a repeated bit, counting or keyboard slides.
const MIN_VARIETY = 8;
const MIN_REPEATED_LETTERS = 16;
const MAX_NEIGHBOUR_SHARE = 0.7;
const KEYBOARD = "qwertyuiopasdfghjklzxcvbnm 1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p"; // rows, then columns

function repeatsItself(value: string): boolean {
  for (let period = 1; period <= value.length / 2; period++) {
    if (value.startsWith(value.slice(period))) return true;
  }
  return false;
}
const areNeighbours = (a: string, b: string): boolean =>
  Math.abs((a.codePointAt(0) ?? 0) - (b.codePointAt(0) ?? 0)) <= 1 || KEYBOARD.includes(a + b) || KEYBOARD.includes(b + a);
function followOns(value: string, gap: number): number {
  const chars = [...value];
  return chars.slice(gap).filter((char, at) => areNeighbours(chars[at] ?? "", char)).length;
}
function isEasyToGuess(value: string): boolean {
  const lower = value.toLowerCase();
  if (new Set(lower).size < MIN_VARIETY) return true;
  const letters = lower.replace(/\d+/g, "");
  if (repeatsItself(lower) || (letters.length >= MIN_REPEATED_LETTERS && repeatsItself(letters))) return true;
  return Math.max(followOns(lower, 1), followOns(lower, 2)) > lower.length * MAX_NEIGHBOUR_SHARE;
}
export const isValidSetupSecret = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 32 && value.length <= 4096 && !isEasyToGuess(value);

async function derive(password: string, saltHex: string, pepper: string): Promise<string> {
  const pepperKey = await crypto.subtle.importKey("raw", encoder.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const peppered = await crypto.subtle.sign("HMAC", pepperKey, encoder.encode(password));
  const key = await crypto.subtle.importKey("raw", peppered, "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: ROUNDS, hash: "SHA-256" }, key, 256));
}

export async function hashPassword(password: string, pepper: string): Promise<{ salt: string; hash: string }> {
  const salt = randomHex(16);
  return { salt, hash: await derive(password, salt, pepper) };
}

// A broken stored row is a failed sign-in, never a crash.
export async function verifyPassword(password: string, salt: string, hash: string, pepper: string): Promise<boolean> {
  if (!SALT_HEX.test(salt) || !HASH_HEX.test(hash)) return false;
  return sameString(await derive(password, salt, pepper), hash);
}
