#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v node >/dev/null; then
  echo "skip: Node is required for the panel unit tests"
  exit 0
fi
# Exclude panel/restore.test.mjs which imports orca/testing and runs under `orca plugin test`.
panel_tests=()
for f in panel/*.test.mjs; do
  [[ "$f" == "panel/restore.test.mjs" ]] && continue
  panel_tests+=("$f")
done
node --test tests/workflow_activity.test.mjs tests/tool_report.test.mjs tests/turnkey-plugin-e2e.test.mjs tests/messy-repo-plugin-e2e.test.mjs tests/skydive-ui-verify.test.mjs tests/run-panel-check.test.mjs tests/export-studio-yaml.test.mjs tests/prune-runs.test.mjs tests/verify-workflow-parity.test.mjs tests/check-bundle-integrity.test.mjs tests/init-view.test.mjs tests/view-guards-and-warnings.test.mjs tests/artifact-tool-and-bot-feedback.test.mjs tests/bundled-engine-e2e.test.mjs tests/repository-studio-e2e.test.mjs tests/run-decisions-e2e.test.mjs bridge.test.mjs "${panel_tests[@]}"
