#!/usr/bin/env node
// Prune stale <run_dir>/worktree checkouts of terminal Giraffe runs while keeping
// run ledgers. Zero dependencies. Dry-run by default.
import { execFileSync } from 'node:child_process'
import { closeSync, constants as fsConstants, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `Usage: prune-runs.mjs [--apply | --dry-run] [--json] [--keep-latest <N>] [--include-failed] [--compact-state] [--force] [--runs-dir <dir>] [--config <path>]
  --apply            Remove eligible worktrees (default is a dry run)
  --dry-run          Report only (default)
  --json             Machine-readable output
  --keep-latest <N>  Keep worktrees of the N newest terminal runs (default 0)
  --include-failed   Also prune worktrees of failed runs
  --compact-state    Also shrink terminal runs' run.state.jsonl to its final snapshot (opt-in)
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
  const opts = { apply: false, dryRun: false, json: false, keepLatest: 0, includeFailed: false, compactState: false, force: false, runsDir: null, config: null }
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
      case '--compact-state': opts.compactState = true; break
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

// Strip a trailing ` # comment` only when no quote precedes it (so the '#' cannot sit inside a quoted scalar).
function stripPlainComment(line) {
  const m = line.match(/\s#/)
  if (!m) return line
  const head = line.slice(0, m.index)
  return /["']/.test(head) ? line : head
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
    const body = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
    const m = body.match(/^(["']?)runs_dir\1[ \t]*:[ \t]*(.*)$/m)
    if (m) {
      value = unquote(m[2])
      if (!value || /^[|>&*{[!]/.test(value)) fail('Unsupported runs_dir syntax in config; use --runs-dir')
    } else if (body.split('\n').map(stripPlainComment).join('\n').includes('runs_dir')) {
      // Comment boundaries inside quoted/flow YAML cannot be established reliably; refuse.
      fail('Unsupported runs_dir syntax in config; use --runs-dir')
    }
  }
  if (value) return isAbsolute(value) ? value : resolve(configDir, value)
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
    const entry = { run_id: name, status: null, created_at: null, time: rst.mtimeMs, runDir, worktree: null, state: 'skipped', reason: null }
    runs.push(entry)
    const { record, reason } = readStatus(join(runDir, 'run.state.jsonl'))
    if (!record) { entry.reason = reason; continue }
    entry.status = record.status
    if (typeof record.created_at === 'string') entry.created_at = record.created_at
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

const compareCompaction = (a, b) =>
  (b.time - a.time) || (b.mtimeMs - a.mtimeMs) || (a.run_id < b.run_id ? 1 : a.run_id > b.run_id ? -1 : 0)

function needsRevisionHistory(record) {
  const rev = record.workflow_revision
  if (rev === null || typeof rev !== 'object' || Array.isArray(rev)) return false
  if (rev.parent_revision_id !== undefined && rev.parent_revision_id !== null) return true
  return typeof rev.revision === 'number' && rev.revision > 1
}

// Stream the state journal, counting non-empty lines and keeping only the final one
// (as an independently owned string) so memory does not grow with journal size.
function scanStateLines(stateFile) {
  const fd = openSync(stateFile, 'r')
  try {
    const chunk = Buffer.allocUnsafe(1 << 20)
    let parts = []
    let total = 0
    let count = 0
    let last = null
    const flush = () => {
      if (parts.length) {
        const text = Buffer.concat(parts).toString('utf8')
        if (text.trim()) { count++; last = text }
      }
      parts = []
    }
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      total += n
      let start = 0
      for (let i = 0; i < n; i++) {
        if (chunk[i] === 0x0a) {
          if (i > start) parts.push(Buffer.from(chunk.subarray(start, i)))
          flush()
          start = i + 1
        }
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start, n)))
    }
    flush()
    return { count, last, total }
  } finally { closeSync(fd) }
}

// Inspect one run.state.jsonl. Only the final non-empty line is parsed.
function inspectState(stateFile, eligible) {
  let scanned
  try { scanned = scanStateLines(stateFile) } catch { return { reason: 'unreadable state' } }
  const lines = { length: scanned.count }
  if (lines.length === 0) return { reason: 'empty state' }
  const finalLine = scanned.last
  let record
  try { record = JSON.parse(finalLine) } catch { return { reason: 'malformed final line' } }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return { reason: 'final line not an object' }
  if (typeof record.status !== 'string') return { reason: 'missing status' }
  const base = { record, status: record.status, bytesBefore: scanned.total, lineCount: lines.length, finalLine }
  if (!eligible.has(record.status)) return { ...base, reason: `status ${sanitizeText(record.status)} not eligible` }
  if (lines.length === 1) return { ...base, reason: 'already compact', ranked: true }
  if (needsRevisionHistory(record)) return { ...base, reason: 'workflow revision history needed' }
  return { ...base, ranked: true }
}

// Plan state compaction; independent of worktree presence.
export function planCompaction(options = {}) {
  const opts = { ...parseArgs([]), ...options }
  const runsInput = resolveRunsDir(opts, opts.cwd || process.cwd())
  let st
  try { st = lstatSync(runsInput) } catch { fail('Runs directory not found') }
  if (st.isSymbolicLink()) fail('Refusing symlinked runs directory')
  if (!st.isDirectory()) fail('Runs path is not a directory')
  const runsReal = realpathSync(runsInput)
  const eligible = new Set(['delivered', 'cancelled'])
  if (opts.includeFailed) eligible.add('failed')
  const items = []
  for (const name of readdirSync(runsReal).sort()) {
    if (name.startsWith('.') || name === 'restored') continue
    const runDir = join(runsReal, name)
    let rst
    try { rst = lstatSync(runDir) } catch { continue }
    if (rst.isSymbolicLink() || !rst.isDirectory()) continue
    const stateFile = join(runDir, 'run.state.jsonl')
    if (!isFile(join(runDir, 'run.jsonl')) || !isFile(stateFile)) continue
    const info = inspectState(stateFile, eligible)
    const created = typeof info.record?.created_at === 'string' ? Date.parse(info.record.created_at) : NaN
    items.push({
      run_id: name, status: info.status ?? null, action: info.reason && !info.ranked ? 'skipped' : 'candidate',
      reason: info.reason ?? null, bytes_before: info.bytesBefore ?? 0, bytes_after: 0, bytes_saved: 0,
      line_count: info.lineCount ?? 0, time: Number.isFinite(created) ? created : rst.mtimeMs,
      created_at: typeof info.record?.created_at === 'string' ? info.record.created_at : null,
      mtimeMs: rst.mtimeMs, runDir, stateFile, finalLine: info.finalLine ?? null, ranked: Boolean(info.ranked)
    })
    const item = items.at(-1)
    delete info.record
    if (item.reason === 'already compact') item.action = 'skipped'
    if (item.action === 'candidate') {
      item.bytes_after = Buffer.byteLength(item.finalLine) + 1
      item.bytes_saved = item.bytes_before - item.bytes_after
    }
  }
  items.filter(i => i.ranked).sort(compareCompaction).forEach((item, idx) => {
    if (idx < opts.keepLatest && item.action === 'candidate') {
      item.action = 'skipped'; item.reason = 'kept by --keep-latest'; item.bytes_after = 0; item.bytes_saved = 0
    }
  })
  for (const item of items) if (item.action !== 'candidate') item.finalLine = null
  return { runsDir: runsReal, items }
}

// Re-verify at apply time that run.state.jsonl is a regular file inside its run dir.
function stateStillSafe(runsDir, item) {
  try {
    const rs = lstatSync(runsDir)
    if (rs.isSymbolicLink() || !rs.isDirectory()) return false
    const runsReal = realpathSync(runsDir)
    const ds = lstatSync(item.runDir)
    if (ds.isSymbolicLink() || !ds.isDirectory()) return false
    const runReal = realpathSync(item.runDir)
    if (runReal !== join(runsReal, item.run_id)) return false
    const fs = lstatSync(item.stateFile)
    if (fs.isSymbolicLink() || !fs.isFile()) return false
    return realpathSync(item.stateFile) === join(runReal, 'run.state.jsonl') && item.stateFile === join(runReal, 'run.state.jsonl')
  } catch { return false }
}

// Atomically replace stateFile with `line` + newline via an exclusive 0o600 sibling temp file.
function writeCompacted(stateFile, line, hooks = {}) {
  const tmp = join(dirname(stateFile), `.run.state.jsonl.${randomBytes(8).toString('hex')}.tmp`)
  let fd = null
  try {
    fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600)
    const data = Buffer.from(`${line}\n`, 'utf8')
    let off = 0
    while (off < data.length) off += writeSync(fd, data, off, data.length - off)
    fsyncSync(fd)
    closeSync(fd); fd = null
    if (hooks.beforeRename) hooks.beforeRename(tmp)
    renameSync(tmp, stateFile)
  } catch (e) {
    if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
    try { unlinkSync(tmp) } catch { /* may not exist */ }
    throw e
  }
}

// Apply a compaction plan: only mutates when opts.apply is set; failed rechecks downgrade to skipped.
export function applyCompaction(plan, options = {}) {
  const opts = { ...parseArgs([]), ...options }
  if (!opts.apply) return plan
  const eligible = new Set(['delivered', 'cancelled'])
  if (opts.includeFailed) eligible.add('failed')
  const skip = (item, reason) => { item.action = 'skipped'; item.reason = reason; item.bytes_after = 0; item.bytes_saved = 0 }
  for (const item of plan.items) {
    if (item.action !== 'candidate') continue
    if (!stateStillSafe(plan.runsDir, item)) { skip(item, 'unsafe path'); continue }
    const cur = inspectState(item.stateFile, eligible)
    if (!cur.ranked || cur.reason || cur.finalLine !== item.finalLine || cur.lineCount < 2) { skip(item, 'state changed'); continue }
    try {
      writeCompacted(item.stateFile, item.finalLine, opts.hooks)
      item.action = 'compacted'
    } catch { skip(item, 'compaction failed') }
  }
  return plan
}

const GIT_PREFIX =['-c', 'core.hooksPath=/dev/null']

function gitEnv() {
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  if (process.env.PATH) env.PATH = process.env.PATH
  return env
}

function git(args, cwd) {
  return execFileSync('git', [...GIT_PREFIX, ...args], { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 })
}

function dirSize(path) {
  let st
  try { st = lstatSync(path) } catch { return 0 }
  let total = st.size
  if (st.isDirectory() && !st.isSymbolicLink()) {
    let names = []
    try { names = readdirSync(path) } catch { /* unreadable */ }
    for (const n of names) total += dirSize(join(path, n))
  }
  return total
}

const hasGitEntry = worktree => { try { lstatSync(join(worktree, '.git')); return true } catch { return false } }

function isDirty(worktree) {
  if (!hasGitEntry(worktree)) {
    // Without git metadata cleanliness is unknown: any content counts as dirty.
    try { return readdirSync(worktree).length > 0 } catch { return true }
  }
  try { return git(['-C', worktree, 'status', '--porcelain', '--untracked-files=all'], worktree).trim() !== '' } catch { return true }
}

// Re-verify that worktree is a real directory located at <runs>/<run_id>/worktree.
function pathStillSafe(runsDir, item) {
  try {
    const rs = lstatSync(runsDir)
    if (rs.isSymbolicLink() || !rs.isDirectory()) return false
    const runsReal = realpathSync(runsDir)
    const ds = lstatSync(item.runDir)
    if (ds.isSymbolicLink() || !ds.isDirectory()) return false
    const runReal = realpathSync(item.runDir)
    if (runReal !== join(runsReal, item.run_id)) return false
    const ws = lstatSync(item.worktree)
    if (ws.isSymbolicLink() || !ws.isDirectory()) return false
    return realpathSync(item.worktree) === join(runReal, 'worktree') && item.worktree === join(runReal, 'worktree')
  } catch { return false }
}

function mainRepoOf(worktree) {
  if (!hasGitEntry(worktree)) return null
  try {
    if (!lstatSync(join(worktree, '.git')).isFile()) return null
    const common = git(['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], worktree).trim()
    if (!common) return null
    return basename(common) === '.git' ? dirname(common) : common
  } catch { return null }
}

export function planPrune(options = {}) {
  const opts = { ...parseArgs([]), ...options }
  const { runsDir, runs } = scanRuns(resolveRunsDir(opts, opts.cwd || process.cwd()), { includeFailed: opts.includeFailed })
  const items = runs.map(r => ({
    run_id: r.run_id, status: r.status, created_at: r.created_at, action: r.state === 'candidate' ? 'candidate' : 'skipped',
    reason: r.reason, bytes: 0, time: r.time, runDir: r.runDir, worktree: r.worktree
  }))
  const eligible = items.filter(i => i.action === 'candidate')
    .sort((a, b) => b.time - a.time || (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))
  eligible.forEach((item, idx) => {
    if (idx < opts.keepLatest) { item.action = 'kept'; item.reason = 'keep-latest'; return }
    item.bytes = dirSize(item.worktree)
    if (!opts.force && isDirty(item.worktree)) { item.action = 'skipped'; item.reason = 'uncommitted changes'; item.bytes = 0 }
  })
  items.sort((a, b) => (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))
  return { mode: opts.apply ? 'apply' : 'dry-run', runsDir, items }
}

export function applyPrune(plan, options = {}, compaction = null) {
  const opts = { ...parseArgs([]), ...options }
  const repos = new Set()
  let removed = 0
  if (opts.apply) {
    for (const item of plan.items) {
      if (item.action !== 'candidate') continue
      if (!pathStillSafe(plan.runsDir, item)) { item.action = 'skipped'; item.reason = 'unsafe path'; item.bytes = 0; continue }
      if (!opts.force && isDirty(item.worktree)) { item.action = 'skipped'; item.reason = 'uncommitted changes'; item.bytes = 0; continue }
      const repo = mainRepoOf(item.worktree)
      if (repo) repos.add(repo)
      let done = false
      if (repo) {
        try { git(['worktree', 'remove', ...(opts.force ? ['--force'] : []), item.worktree], repo); done = true } catch { /* registered: never fall back */ }
      } else {
        if (!pathStillSafe(plan.runsDir, item)) { item.action = 'skipped'; item.reason = 'unsafe path'; item.bytes = 0; continue }
        try { rmSync(item.worktree, { recursive: true, force: true }); done = true } catch { /* reported below */ }
      }
      if (done) { item.action = 'pruned'; removed++ } else { item.action = 'skipped'; item.reason = 'removal failed'; item.bytes = 0 }
    }
    if (removed > 0) {
      for (const repo of repos) { try { git(['worktree', 'prune'], repo) } catch { /* best effort */ } }
    }
  }
  return buildReport(plan, compaction)
}

export function buildReport(plan, compaction = null) {
  const runs = plan.items.map(i => ({
    run_id: sanitizeText(i.run_id), status: i.status === null ? null : sanitizeText(i.status), created_at: i.created_at === null ? null : sanitizeText(i.created_at),
    action: i.action, reason: i.reason ? sanitizeText(i.reason) : null, bytes: i.bytes
  }))
  const sum = acts => plan.items.filter(i => acts.includes(i.action)).reduce((n, i) => n + i.bytes, 0)
  const report = {
    mode: plan.mode,
    totals: {
      considered: runs.length,
      pruned_or_candidates: plan.items.filter(i => i.action === 'candidate' || i.action === 'pruned').length,
      skipped: plan.items.filter(i => i.action === 'skipped').length,
      reclaimable_bytes: sum(['candidate', 'pruned']),
      reclaimed_bytes: sum(['pruned'])
    },
    runs
  }
  if (compaction) report.state_compaction = buildCompactionReport(compaction)
  return report
}

function buildCompactionReport(compaction) {
  const items = compaction.items
  const active = items.filter(i => i.action === 'candidate' || i.action === 'compacted')
  const total = (list, key) => list.reduce((n, i) => n + i[key], 0)
  return {
    totals: {
      considered: items.length,
      compacted_or_candidates: active.length,
      skipped: items.filter(i => i.action === 'skipped').length,
      bytes_before: total(active, 'bytes_before'),
      bytes_after: total(active, 'bytes_after'),
      reclaimable_bytes: total(active, 'bytes_saved'),
      reclaimed_bytes: total(items.filter(i => i.action === 'compacted'), 'bytes_saved')
    },
    runs: items.map(i => ({
      run_id: sanitizeText(i.run_id), status: i.status === null ? null : sanitizeText(i.status), action: i.action,
      reason: i.reason ? sanitizeText(i.reason) : null, bytes_before: i.bytes_before, bytes_after: i.bytes_after,
      bytes_saved: i.bytes_saved, line_count: i.line_count
    }))
  }
}

export function formatReport(report) {
  const lines = report.runs.map(r => `${r.run_id}: ${r.action}${r.reason ? ` (${r.reason})` : ''}${r.status ? ` [${r.status}]` : ''} ${r.bytes} bytes`)
  const t = report.totals
  lines.push(`${report.mode}: considered ${t.considered}, ${t.pruned_or_candidates} ${report.mode === 'apply' ? 'pruned' : 'candidates'}, skipped ${t.skipped}, reclaimable ${t.reclaimable_bytes} bytes, reclaimed ${t.reclaimed_bytes} bytes`)
  const c = report.state_compaction
  if (c) {
    const ct = c.totals
    lines.push(`state compaction: considered ${ct.considered}, ${ct.compacted_or_candidates} ${report.mode === 'apply' ? 'compacted' : 'candidates'}, skipped ${ct.skipped}, ${report.mode === 'apply' ? `saved ${ct.reclaimed_bytes}` : `reclaimable ${ct.reclaimable_bytes}`} bytes`)
  }
  return lines.join('\n')
}

export function main(argv, out = process.stdout, err = process.stderr) {
  try {
    const opts = parseArgs(argv)
    const prunePlan = planPrune(opts)
    const compaction = opts.compactState ? applyCompaction(planCompaction(opts), opts) : null
    const report = applyPrune(prunePlan, opts, compaction)
    out.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`)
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
