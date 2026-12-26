-- SPDX-FileCopyrightText: 2026 ItsWempo
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Blog sessions remember the Wempo Accounts auth epoch they were made with
-- and when Accounts last confirmed them. A session is re-checked against
-- Accounts at most every 5 minutes; checked_at 0 means "check on next use",
-- so sessions from before this migration are checked straight away.

ALTER TABLE sessions ADD COLUMN auth_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
