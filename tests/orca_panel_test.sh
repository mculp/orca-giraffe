#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ruby_bin="${GIRAFFE_TEST_RUBY:-$(node -e 'import("./bridge.mjs").then(async m => { const r = await m.discoverRuby(); if (r) process.stdout.write(r) })' 2>/dev/null || true)}"
"${ruby_bin:-ruby}" tests/orca_panel_test.rb
