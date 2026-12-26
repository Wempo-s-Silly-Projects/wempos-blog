#!/usr/bin/env bash
# The one "is it done?" check: syntax of every JS file, then the tests.
# SPDX-License-Identifier: AGPL-3.0-or-later
# SPDX-FileCopyrightText: 2026 ItsWempo
set -euo pipefail
cd "$(dirname "$0")/.."
for file in src/*.js scripts/*.js tests/*.js; do
  node --check "$file"
done
pnpm test
echo "all good :3"
