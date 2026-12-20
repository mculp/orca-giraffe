#!/usr/bin/env node
// Prune stale <run_dir>/worktree checkouts of terminal Giraffe runs while keeping
// run ledgers. Zero dependencies. Dry-run by default.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `Usage: prune-runs.mjs [--apply | --dry-run] [--json] [--keep-latest <N>] [--include-failed] [--force] [--runs-dir <dir>] [--config <path>]
  --apply            Remove eligible worktrees (default is a dry run)
  --dry-run          Report only (default)
  --json             Machine-readable output
  --keep-latest <N>  Keep worktrees of the N newest terminal runs (default 0)
  --include-failed   Also prune worktrees of failed runs
  --force            Also remove worktrees with uncommitted or untracked changes
  --runs-dir <dir>   Runs directory (default .giraffe/runs)
  --config <path>    Discover the runs directory from a Giraffe config`

export class PruneError extends Error {}

export function sanitizeText(text) {
  return String(text ?? '')
    .replace(/\/(?:Users|home|private|tmp|var|opt|Volumes)\/[^\s),;"']+/g, '<path>')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const fail = message => { throw new PruneError(message) }
const usageFail = message => fail(`${message}\n${USAGE}`)

export function parseArgs(argv) {
  const opts = { apply: false, dryRun: false, json: false, keepLatest: 0, includeFailed: false, force: false, runsDir: null, config: null }
  const args = [...argv]
  const value = flag => {
    const v = args.shift()
    if (v === undefined || v.startsWith('--')) usageFail(`${flag} requires a value`)
    return v
  }
  while (args.length) {
    const arg = args.shift()
    switch (arg) {
      case '--apply': opts.apply = true; break
      case '--dry-run': opts.dryRun = true; break
      case '--json': opts.json = true; break
      case '--include-failed': opts.includeFailed = true; break
      case '--force': opts.force = true; break
      case '--runs-dir': opts.runsDir = value(arg); break
      case '--config': opts.config = value(arg); break
      case '--keep-latest': {
        const v = value(arg)
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) usageFail('--keep-latest must be a non-negative integer')
        opts.keepLatest = Number(v)
        break
      }
      default: usageFail(`Unknown argument: ${arg}`)
    }
  }
  if (opts.apply && opts.dryRun) usageFail('--apply and --dry-run cannot be combined')
  return opts
}

function unquote(raw) {
  let v = raw.replace(/\s+#.*$/, '').trim()
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1)
  return v
}

function configRunsDir(configPath) {
  const path = resolve(configPath)
  let text
  try { text = readFileSync(path, 'utf8') } catch { fail('Cannot read config file') }
  const configDir = dirname(path)
  const root = basename(configDir) === '.giraffe' ? dirname(configDir) : configDir
  let value = null
  if (path.endsWith('.json')) {
    let data
    try { data = JSON.parse(text) } catch { fail('Config file is not valid JSON') }
    if (data && typeof data.runs_dir === 'string') value = data.runs_dir
  } else {
    const m = text.match(/^runs_dir:[ \t]*(.*)$/m)
    if (m) value = unquote(m[1])
  }
  if (value) return isAbsolute(value) ? value : resolve(root, value)
  return basename(configDir) === '.giraffe' ? join(configDir, 'runs') : join(root, '.giraffe', 'runs')
}

export function resolveRunsDir(opts, cwd = process.cwd()) {
  if (opts.runsDir) return resolve(cwd, opts.runsDir)
  if (opts.config) return configRunsDir(resolve(cwd, opts.config))
  return join(cwd, '.giraffe', 'runs')
}

const isFile = path => { try { return lstatSync(path).isFile() } catch { return false } }

function readStatus(stateFile) {
  try {
    const lines = readFileSync(stateFile, 'utf8').split('\n').filter(l => l.trim())
    const record = JSON.parse(lines.at(-1))
    if (record === null || typeof record !== 'object' || typeof record.status !== 'string') return { reason: 'missing status' }
    return { record }
  } catch {
    return { reason: 'unreadable state' }
  }
}

// Returns { runsDir, runs: [{ run_id, status, time, runDir, worktree, state, reason }] }
// state is 'candidate' or 'skipped'; only candidates have a verified worktree path.
export function scanRuns(runsDirInput, { includeFailed = false } = {}) {
  let st
  try { st = lstatSync(runsDirInput) } catch { fail('Runs directory not found') }
  if (st.isSymbolicLink()) fail('Refusing symlinked runs directory')
  if (!st.isDirectory()) fail('Runs path is not a directory')
  const runsReal = realpathSync(runsDirInput)
  const eligible = new Set(['delivered', 'cancelled'])
  if (includeFailed) eligible.add('failed')
  const runs = []
  for (const name of readdirSync(runsReal).sort()) {
    if (name.startsWith('.') || name === 'restored') continue
    const runDir = join(runsReal, name)
    let rst
    try { rst = lstatSync(runDir) } catch { continue }
    if (rst.isSymbolicLink() || !rst.isDirectory()) continue
    if (!isFile(join(runDir, 'run.jsonl')) || !isFile(join(runDir, 'run.state.jsonl'))) continue
    const entry = { run_id: name, status: null, time: rst.mtimeMs, runDir, worktree: null, state: 'skipped', reason: null }
    runs.push(entry)
    const { record, reason } = readStatus(join(runDir, 'run.state.jsonl'))
    if (!record) { entry.reason = reason; continue }
    entry.status = record.status
    const created = typeof record.created_at === 'string' ? Date.parse(record.created_at) : NaN
    if (Number.isFinite(created)) entry.time = created
    if (!eligible.has(record.status)) { entry.reason = `status ${sanitizeText(record.status)} not eligible`; continue }
    const worktree = join(runDir, 'worktree')
    let wst
    try { wst = lstatSync(worktree) } catch { entry.reason = 'no worktree'; continue }
    let real
    try { real = realpathSync(worktree) } catch { real = null }
    if (wst.isSymbolicLink() || !wst.isDirectory() || real === null ||
        real !== join(realpathSync(runDir), 'worktree') || !real.startsWith(runsReal + sep)) {
      entry.reason = 'unsafe path'
      continue
    }
    entry.worktree = real
    entry.state = 'candidate'
  }
  return { runsDir: runsReal, runs }
}

export function main(argv, out = process.stdout, err = process.stderr) {
  try {
    const opts = parseArgs(argv)
    const { runs } = scanRuns(resolveRunsDir(opts), { includeFailed: opts.includeFailed })
    const report = runs.map(r => ({ run_id: r.run_id, status: r.status, state: r.state, reason: r.reason }))
    if (opts.json) out.write(`${JSON.stringify({ runs: report }, null, 2)}\n`)
    else out.write(`${report.map(r => `${r.run_id}: ${r.state}${r.reason ? ` (${sanitizeText(r.reason)})` : ''}`).join('\n')}\n`)
    return 0
  } catch (e) {
    err.write(`${sanitizeText(e instanceof PruneError ? e.message.split('\n')[0] : e?.message)}\n`)
    if (e instanceof PruneError && e.message.includes('\n')) err.write(`${e.message.split('\n').slice(1).join('\n')}\n`)
    return 1
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2))
}
