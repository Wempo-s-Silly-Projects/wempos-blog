-- SPDX-FileCopyrightText: 2026 ItsWempo
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- The blog's own sign-in: one writer, with a username and password made at
-- /admin/setup. Only adds tables. `accounts`, `sessions` and `meta` from 0001
-- belong to the old Wempo Accounts sign-in and aren't used any more.

CREATE TABLE writer (
  id INTEGER PRIMARY KEY CHECK (id = 1), -- one writer, one row
  username TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  totp_secret TEXT, -- the locked authenticator seed; NULL = 2FA is off
  totp_pending TEXT, -- a locked seed waiting for its first right code
  totp_last_step INTEGER NOT NULL DEFAULT 0, -- the newest code used: each works once
  code_failures INTEGER NOT NULL DEFAULT 0, -- wrong app codes since the last right one
  updated_at INTEGER NOT NULL
);

CREATE TABLE used_setup_codes (
  code_hash TEXT PRIMARY KEY -- sha256: each setup code works once, ever
);

CREATE TABLE writer_sessions (
  token_hash TEXT PRIMARY KEY, -- sha256 of the cookie
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE recovery_codes (
  code_hash TEXT PRIMARY KEY -- sha256; the row goes when the code is used
);
