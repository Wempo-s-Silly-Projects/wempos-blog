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

// 2FA code, ported from the forum (api/core/totp.ts, totp-secret-box.ts,
// twofa.ts and its QR drawing): RFC 6238 codes, recovery codes, and the
// AES-256-GCM box that keeps the authenticator seed unreadable in the database.

import qrcode from "qrcode-generator";
import { hex, sameString } from "./password.ts";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SEED_BYTES = 20; // 160 bits, RFC 4226's size
const STEP_SECONDS = 30;
const DIGITS = 6;
const RECOVERY_CODES = 10;
const QUIET_ZONE = 4;
const BOX_PREFIX = "tsb1.";
const BOX_KEY_INFO = "wempos-blog totp-secret v1";
const BOX_OWNER = "blog-writer:1"; // bound into the box, so it can't open anywhere else
const IV_BYTES = 12;
const encoder = new TextEncoder();

function base32Encode(bytes: Uint8Array): string {
  const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((group) => BASE32[parseInt(group.padEnd(5, "0"), 2)]).join("");
}
function base32Decode(text: string): Uint8Array<ArrayBuffer> {
  const bits = [...text].map((char) => BASE32.indexOf(char).toString(2).padStart(5, "0")).join("");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) => parseInt(byte, 2));
}

export const newSeed = (): string => base32Encode(crypto.getRandomValues(new Uint8Array(SEED_BYTES)));

async function codeAt(key: CryptoKey, step: number): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const digest = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = digest.getUint8(digest.byteLength - 1) & 15;
  return String((digest.getUint32(offset) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, "0");
}

// The time step a code belongs to, one step of clock drift allowed each way,
// or null. The caller spends the step, so a code works once.
export async function matchStep(seed: string, code: string, seconds: number): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const key = await crypto.subtle.importKey("raw", base32Decode(seed), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const current = Math.floor(seconds / STEP_SECONDS);
  for (const step of [current - 1, current, current + 1]) {
    if (sameString(await codeAt(key, step), code)) return step;
  }
  return null;
}

export function otpauthUri(seed: string, issuer: string, account: string): string {
  const [name, who] = [encodeURIComponent(issuer), encodeURIComponent(account)];
  return `otpauth://totp/${name}:${who}?secret=${seed}&issuer=${name}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

// Drawn here on the server, so the seed never goes to a picture service and
// the page needs no script.
export function qrSvg(text: string, label: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) path += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`;
    }
  }
  const extent = size + QUIET_ZONE * 2;
  return `<svg class="qr" viewBox="0 0 ${extent} ${extent}" role="img" aria-label="${label}"><rect width="${extent}" height="${extent}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

// ---- recovery codes: 10 base32 characters shown as K7QXM-2RTZA ----

export const newRecoveryCodes = (): string[] => Array.from({ length: RECOVERY_CODES }, () => {
  // 32 symbols divide 256 evenly, so byte & 31 is unbiased.
  const chars = Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => BASE32[byte & 31]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
});
export function plainRecoveryCode(value: string): string | null {
  const compact = value.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z2-7]{10}$/.test(compact) ? compact : null;
}

// ---- the sealed seed: "tsb1." + hex(iv || ciphertext and tag) ----

async function boxKey(pepper: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(pepper), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(BOX_KEY_INFO) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}
const cipher = (iv: Uint8Array<ArrayBuffer>) => ({ name: "AES-GCM", iv, additionalData: encoder.encode(BOX_OWNER) });

export async function sealSeed(seed: string, pepper: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  return BOX_PREFIX + hex(iv) + hex(await crypto.subtle.encrypt(cipher(iv), await boxKey(pepper), encoder.encode(seed)));
}

// Null for anything that won't open, which then counts as a wrong code.
export async function openSeed(box: string, pepper: string): Promise<string | null> {
  if (!box.startsWith(BOX_PREFIX)) return null;
  const bytes = Uint8Array.from(box.slice(BOX_PREFIX.length).match(/../g) ?? [], (pair) => parseInt(pair, 16));
  try {
    const plain = await crypto.subtle.decrypt(cipher(bytes.slice(0, IV_BYTES)), await boxKey(pepper), bytes.slice(IV_BYTES));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
