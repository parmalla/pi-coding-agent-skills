#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

node --test tests/subagent/lifecycle.test.mjs
pi --mode json -p -ne -e tests/subagent/run-tests.ts
