#!/usr/bin/env bash
# The development kit is bundled with Orca. No plugin gets loaded or installed.
set -euo pipefail
cd "$(dirname "$0")/.."
orca_bin="${ORCA_CLI_COMMAND:-${ORCA_BIN:-orca}}"
if ! command -v "$orca_bin" >/dev/null; then
  echo "skip: Orca CLI not installed"
  exit 0
fi
"$orca_bin" plugin validate .
"$orca_bin" plugin inspect . --json >/dev/null
"$orca_bin" plugin check . --json

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git init -q -b main "$work/app"
git -C "$work/app" -c user.name=Test -c user.email=giraffe@example.test -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -q --allow-empty -m base
git -C "$work/app" remote add origin "$work/offline.git"
cat > "$work/config.json" <<'JSON'
{"repo":"app","base":"main","github_repo":"example/app","store":"local","runner":"scripted","script":"script.json","checks":[["true"]],"spec_command":["ruby","{spec}"],"workflow":{"settings":{"INVESTIGATE":{"enabled":true}}}}
JSON
echo '{"id":"DEMO-1","title":"Show a greeting","description":"Hello."}' > "$work/ticket.json"
echo '{
  "triage": [{"questions":[],"summary":"Greeting for 日本語","ui":false,"bug":false,"outcome_register":{
    "why":"People need the requested greeting.",
    "actors":[{"id":"actor:user","situation":"A person reading a greeting."}],
    "positive_postconditions":[{"id":"outcome:greeting","statement":"Show the requested greeting."}],
    "negative_face":[{"id":"constraint:input","statement":"Keep inputs readable."}],
    "declared_gaps":[]
  }}],
  "investigate": [{"questions":["Which greeting?"]},{"questions":["What language?"]}]
}' > "$work/script.json"

ruby_bin="${GIRAFFE_TEST_RUBY:-$(node -e 'import("./bridge.mjs").then(async m => { const r = await m.discoverRuby(); if (!r) process.exit(1); process.stdout.write(r) })')}"
rubylib="$PWD/vendor/giraffe-rb/lib:$PWD/vendor/gems/json_schemer/lib:$PWD/vendor/gems/hana/lib:$PWD/vendor/gems/regexp_parser/lib:$PWD/vendor/gems/simpleidn/lib"
env -u BUNDLE_GEMFILE -u RUBYOPT -u GEM_HOME -u GEM_PATH RUBYLIB="$rubylib" \
  "$ruby_bin" "$PWD/vendor/giraffe-rb/bin/giraffe" start --config "$work/config.json" --ticket-file "$work/ticket.json" >/dev/null

export GIRAFFE_TEST_ROOT="$work/.giraffe/runs"
export GIRAFFE_TEST_CONFIG="$work/config.json"
export GIRAFFE_TEST_BIN="$PWD/vendor/giraffe-rb/bin/giraffe"
export GIRAFFE_TEST_RUBY="$ruby_bin"
# Desktop workers may start with the C locale. Exercise Unicode round trips
# in the controller and in the separate writer it starts.
LC_ALL=C LANG=C "$orca_bin" plugin test . --json
