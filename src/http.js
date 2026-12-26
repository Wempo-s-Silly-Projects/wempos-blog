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

// Small helpers every /admin page uses.

import { html, page } from "./site.js";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data: https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex",
};

// Throw it anywhere; the message is what the person sees.
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const now = () => Math.floor(Date.now() / 1000);

export const adminPage = (title, body, status = 200) =>
  new Response(page({ title, description: title, path: "/admin", body }), { status, headers: HEADERS });

export const redirect = (location, headers = {}) =>
  new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...headers } });

export const errorBox = (message) => message && html`<p class="notice error" role="alert">${message}</p>`;
export const csrfField = (session) => html`<input type="hidden" name="csrf" value="${session.csrf}">`;

// A text field from a form; "" when it's missing or a file.
export function field(form, name) {
  const value = form.get(name);
  return typeof value === "string" ? value.replaceAll("\r\n", "\n") : "";
}

export async function limit(limiter, key) {
  if (limiter && !(await limiter.limit({ key })).success) {
    throw new HttpError(429, "whoa, slow down a sec! try again in a minute.");
  }
}

// One rate-limit key per visitor: the /64 network for IPv6, the address for IPv4.
export function visitorKey(request) {
  const ip = (request.headers.get("cf-connecting-ip") ?? "").trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip || "unknown";
  if (!URL.canParse(`http://[${ip}]/`)) return "unknown";
  const [head, tail] = new URL(`http://[${ip}]/`).hostname.slice(1, -1).split("::"); // one spelling per address
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = Array(8 - left.length - right.length).fill("0");
  return `${[...left, ...zeros, ...right].slice(0, 4).join(":")}::/64`;
}
