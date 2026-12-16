# orca-giraffe

Orca desktop plugin for Giraffe workflows, run controls, and run artifacts.

## Install

Install this repository directly in Orca, or load a local checkout from the repository root under **Settings → Plugins → Development folders**:

```sh
orca plugin inspect . --json
orca plugin dev load . --json
orca plugin open local.giraffe --panel runs
```

To unload a development checkout later:

```sh
orca plugin dev unload .
```

### Trust and permissions

Review the manifest and grants before approving installation. If Orca reports `approval_required`, inspect the prompt and follow its instructions.

- **Capability**: `settings:own` only.
- **Execution**: `trusted-worker` Node process running with your local machine access, which can invoke the executables you configure in plugin settings.
- Use trusted plugin sources, executables, repositories, configurations, and run directories.

## Preview (no Ruby required)

The plugin opens in **Preview** mode before any local paths are configured. Preview includes sample runs (`DEMO-42`, `DEMO-41`, `DEMO-39`), Adopt PR sample review, and **Workflow Studio** without Ruby, a Giraffe checkout, or Linear access.

You can also build a standalone HTML preview with Node.js and open it in a browser:

```sh
mkdir -p .giraffe
node scripts/orca_preview.mjs > .giraffe/Giraffe-preview.html
```

## Live runs

Live runs require the [giraffe-rb](https://github.com/mculp/giraffe-rb) engine or any compatible `giraffe` executable that supports:

- `giraffe control --config <path>` (JSON request on stdin, JSON response on stdout)
- `giraffe observe ... --runs-dir <path>` and `giraffe artifact <run_id> <artifact_id> --runs-dir <path>` for read-only inspection

Set absolute paths under **Settings → Plugins → Giraffe**:

| Setting | Key | Purpose |
| --- | --- | --- |
| Giraffe executable | `giraffePath` | Absolute path to a trusted `bin/giraffe` or installed `giraffe` executable |
| Giraffe configuration | `configPath` | Absolute path to a trusted `giraffe.json` (enables controls and selects its `runs_dir`) |
| Read-only runs directory | `runsDir` | Optional absolute path for journal inspection when `configPath` is empty |
| Ruby executable (optional) | `rubyPath` | Optional absolute path to Ruby 3.4+ for source checkouts when Orca has a different `PATH` |

See [docs/orca.md](docs/orca.md) for full usage and [docs/workflows.md](docs/workflows.md) for Workflow Studio.

## Contributing

Keep `orca-plugin.json` manifest ID (`giraffe`), settings keys, and `settings:own` capability stable, and keep repository files free of private or team-specific details.

Use Ruby 3.4+ with `json_schemer` 2.5, Node.js, Chrome and the Orca CLI. The suite assembles a temporary combined distribution from this plugin and the exact [core revision](core-revision). It never changes the core checkout. Fetch the revision if your clone does not contain it. The desktop worker check skips when Orca is unavailable, so run it locally before shipping.

```sh
git -C /path/to/giraffe-rb fetch origin "$(cat core-revision)"
bin/test /path/to/giraffe-rb
mkdir -p .giraffe
node scripts/orca_preview.mjs > .giraffe/Giraffe-preview.html
```
