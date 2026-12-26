-- SPDX-FileCopyrightText: 2026 ItsWempo
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- The blog's own sign-in: one username and password, made in /admin/setup
-- with the SETUP_SECRET code. Only adds a table, so older code keeps working.

CREATE TABLE sign_in (
  id INTEGER PRIMARY KEY CHECK (id = 1), -- one writer, one row
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  username TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  setup_hash TEXT NOT NULL, -- sha256 hex of the code that made it: each code works once
  updated_at INTEGER NOT NULL
);
