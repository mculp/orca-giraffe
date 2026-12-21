# orca-giraffe

Zero-config Orca desktop plugin for Giraffe workflows, run controls, and run artifacts.

## Install (Zero Config)

Install this repository directly in Orca, or load a local checkout from the repository root under **Settings → Plugins → Development folders**:

```sh
orca plugin validate .
orca plugin inspect . --json
orca plugin dev load . --json
orca plugin open local.giraffe --panel runs
```

To unload a development checkout later:

```sh
orca plugin dev unload .
```

### How zero-config works

- **Self-bundled core**: A pinned copy of [giraffe-rb](https://github.com/mculp/giraffe-rb) and its four pure-Ruby runtime gems (`json_schemer`, `hana`, `regexp_parser`, `simpleidn`) ship under `vendor/`. No `bundle install`, C compiler, or separate checkout is required.
- **Workspace auto-discovery**: Using `workspace:read`, the plugin probes your focused local Orca workspace first (then other local workspaces) for `.giraffe/config.yml`, `.giraffe/config.yaml`, `.giraffe/config.json`, `giraffe.json`, or `config/orca.json`. When multiple local workspaces have Giraffe configs, a workspace switcher appears in the panel header.
- **Ruby auto-discovery**: Automatically finds Ruby 3.3+ (preferring 3.4.x) across `mise`, `rbenv`, `asdf`, `chruby`, Homebrew, and `PATH` (skipping macOS system Ruby 2.6), invoking it by absolute path without prepending to `PATH` so target repository shims are never shadowed.
- **Preview fallback**: When no workspace has a Giraffe config yet, the panel opens in **Preview** mode with sample runs (`DEMO-42`, `DEMO-41`, `DEMO-39`), Adopt PR sample review, and **Workflow Studio**.

### Trust and permissions

Review the manifest and grants before approving installation. If Orca reports `approval_required`, inspect the prompt and follow its instructions.

- **Capabilities**: `settings:own` and `workspace:read`.
- **Execution**: `trusted-worker` Node process running with your local machine access, which runs the bundled Giraffe engine (or an optional configured override) against local workspace configurations.
- Use trusted plugin sources, repositories, configurations, and run directories.

## Optional overrides

All plugin settings under **Settings → Plugins → Giraffe** are optional developer overrides and default to blank:

| Setting | Key | Purpose |
| --- | --- | --- |
| Giraffe executable (optional override) | `giraffePath` | Leave blank to use the bundled `vendor/giraffe-rb/bin/giraffe` engine |
| Giraffe configuration (optional override) | `configPath` | Leave blank to auto-discover `.giraffe/config.yml`, `giraffe.json`, or `config/orca.json` from local Orca workspaces |
| Read-only runs directory (optional) | `runsDir` | Optional absolute path for read-only journal inspection when no configuration is set or discovered |
| Ruby executable (optional override) | `rubyPath` | Leave blank to auto-discover Ruby 3.3+ (preferring 3.4.x) |

See [docs/orca.md](docs/orca.md) for full usage and [docs/workflows.md](docs/workflows.md) for Workflow Studio.

## Updating the bundled core

Refresh `vendor/` from a local `giraffe-rb` checkout:

```sh
node scripts/bundle-core.mjs --source /path/to/giraffe-rb --ref <sha-or-ref>
```

## Contributing

Keep `orca-plugin.json` manifest ID (`giraffe`) and settings keys stable, and keep repository files free of private or organization-specific details.

Run the full verification suite:

```sh
bin/test
mkdir -p .giraffe
node scripts/orca_preview.mjs > .giraffe/Giraffe-preview.html
```

After re-bundling `vendor/` (see above), run the bundle integrity check:

```sh
node scripts/check-bundle-integrity.mjs --json
```

It verifies that `core-revision` matches `vendor/manifest.json`, that no native extensions leaked into `vendor/gems/`, that no private paths or ticket prefixes are tracked, and that the bundled engine boots under a clean `RUBYLIB`. It exits non-zero on any failure and also runs in CI via `bash tests/workflow_activity_test.sh`.
