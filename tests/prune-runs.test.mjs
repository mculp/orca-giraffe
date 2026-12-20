import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, utimesSync } from 'node:fs'
import { planPrune, applyPrune, parseArgs, scanRuns, main, resolveRunsDir, sanitizeText, PruneError } from '../scripts/prune-runs.mjs'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'prune-')))
  const runs = join(root, '.giraffe', 'runs')
  mkdirSync(runs, { recursive: true })
  return { root, runs }
}
function addRun(runs, id, state, { worktree = true } = {}) {
  const d = join(runs, id)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'run.jsonl'), '{}\n')
  writeFileSync(join(d, 'run.state.jsonl'), state)
  if (worktree) mkdirSync(join(d, 'worktree'))
  return d
}
const st = (status, extra = {}) => `${JSON.stringify({ status: 'running' })}\n${JSON.stringify({ status, ...extra })}\n`

test('parseArgs defaults and validation', () => {
  assert.deepEqual(parseArgs([]), { apply: false, dryRun: false, json: false, keepLatest: 0, includeFailed: false, force: false, runsDir: null, config: null })
  assert.equal(parseArgs(['--keep-latest', '3', '--apply']).keepLatest, 3)
  for (const bad of [['--keep-latest', '-1'], ['--keep-latest', '1.5'], ['--keep-latest'], ['--runs-dir'], ['--bogus'], ['--apply', '--dry-run']]) {
    assert.throws(() => parseArgs(bad), PruneError, bad.join(' '))
  }
})

test('scanRuns classifies runs by status', () => {
  const { runs } = fixture()
  addRun(runs, 'a', st('delivered', { created_at: '2024-01-01T00:00:00Z' }))
  addRun(runs, 'b', st('cancelled'))
  addRun(runs, 'c', st('failed'))
  for (const s of ['running', 'paused', 'waiting_for_answers', 'waiting_for_approval', 'weird']) addRun(runs, `s-${s}`, st(s))
  addRun(runs, 'corrupt', '{not json\n')
  addRun(runs, 'nostatus', '{"x":1}\n')
  addRun(runs, 'nowt', st('delivered'), { worktree: false })
  mkdirSync(join(runs, '.workflows'))
  const by = r => Object.fromEntries(r.runs.map(x => [x.run_id, x]))
  let res = by(scanRuns(runs))
  assert.equal(res.a.state, 'candidate')
  assert.equal(res.a.time, Date.parse('2024-01-01T00:00:00Z'))
  assert.equal(res.b.state, 'candidate')
  assert.equal(res.c.state, 'skipped')
  assert.equal(res.nowt.reason, 'no worktree')
  for (const k of ['s-running', 's-paused', 's-waiting_for_answers', 's-waiting_for_approval', 's-weird', 'corrupt', 'nostatus']) assert.equal(res[k].state, 'skipped', k)
  assert.equal(res['.workflows'], undefined)
  res = by(scanRuns(runs, { includeFailed: true }))
  assert.equal(res.c.state, 'candidate')
})

test('scanRuns refuses symlinks', () => {
  const { root, runs } = fixture()
  const outside = join(root, 'outside')
  mkdirSync(join(outside, 'keep'), { recursive: true })
  const d = addRun(runs, 'x', st('delivered'), { worktree: false })
  symlinkSync(outside, join(d, 'worktree'))
  const real = addRun(root, 'real', st('delivered'))
  symlinkSync(real, join(runs, 'linked'))
  const res = scanRuns(runs)
  assert.equal(res.runs.find(r => r.run_id === 'x').reason, 'unsafe path')
  assert.equal(res.runs.find(r => r.run_id === 'linked'), undefined)
  const link = join(root, 'runs-link')
  symlinkSync(runs, link)
  assert.throws(() => scanRuns(link), PruneError)
})

test('resolveRunsDir precedence', () => {
  const { root } = fixture()
  writeFileSync(join(root, '.giraffe', 'config.yml'), 'runs_dir: "out/r"\n')
  writeFileSync(join(root, 'cfg.json'), JSON.stringify({ runs_dir: 'jr' }))
  assert.equal(resolveRunsDir({ runsDir: '/x/y' }, root), '/x/y')
  assert.equal(resolveRunsDir({ config: '.giraffe/config.yml' }, root), join(root, 'out/r'))
  assert.equal(resolveRunsDir({ config: 'cfg.json' }, root), join(root, 'jr'))
  writeFileSync(join(root, '.giraffe', 'config.yaml'), 'name: x\n')
  assert.equal(resolveRunsDir({ config: '.giraffe/config.yaml' }, root), join(root, '.giraffe', 'runs'))
  assert.equal(resolveRunsDir({}, root), join(root, '.giraffe', 'runs'))
})

test('main reports without leaking paths and sanitizeText strips them', () => {
  const { root, runs } = fixture()
  addRun(runs, 'a', st('delivered'))
  const o = { s: '', write(x) { this.s += x } }
  const e = { s: '', write(x) { this.s += x } }
  assert.equal(main(['--runs-dir', runs, '--json'], o, e), 0)
  assert.equal(JSON.parse(o.s).runs[0].action, 'candidate')
  assert.equal(main(['--runs-dir', join(root, 'missing')], o, e), 1)
  assert.ok(!e.s.includes(root))
  assert.equal(sanitizeText('see /Users/someone/x now\u0007'), 'see <path> now')
  rmSync(root, { recursive: true, force: true })
})

const G = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function gitFixture() {
  const { root, runs } = fixture()
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'f.txt'), 'hello\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  const add = (id, status, extra = {}) => {
    const d = addRun(runs, id, st(status, extra), { worktree: false })
    git(repo, 'worktree', 'add', '-q', '-b', `b-${id}`, join(d, 'worktree'))
    return d
  }
  return { root, runs, repo, add }
}
const run = (runs, args) => {
  const o = { s: '', write(x) { this.s += x } }
  const e = { s: '', write(x) { this.s += x } }
  const code = main(['--runs-dir', runs, '--json', ...args], o, e)
  return { code, out: o.s, err: e.s, json: o.s ? JSON.parse(o.s) : null }
}
const byId = r => Object.fromEntries(r.json.runs.map(x => [x.run_id, x]))

test('dry run reports candidates and changes nothing; output is deterministic', () => {
  const { runs, add } = gitFixture()
  add('d1', 'delivered'); add('c1', 'cancelled')
  const a = run(runs, [])
  const b = run(runs, [])
  assert.equal(a.out, b.out)
  assert.equal(a.json.mode, 'dry-run')
  assert.deepEqual(Object.keys(a.json), ['mode', 'totals', 'runs'])
  assert.equal(a.json.totals.pruned_or_candidates, 2)
  assert.ok(a.json.totals.reclaimable_bytes > 0)
  assert.equal(a.json.totals.reclaimed_bytes, 0)
  assert.deepEqual(a.json.runs.map(r => r.run_id), ['c1', 'd1'])
  assert.ok(existsSync(join(runs, 'd1', 'worktree', 'f.txt')))
  assert.ok(!a.out.includes(runs))
})

test('apply removes terminal worktrees via git, keeps ledgers, skips others', () => {
  const { runs, repo, add } = gitFixture()
  add('d1', 'delivered'); add('c1', 'cancelled'); add('f1', 'failed')
  for (const s of ['running', 'paused', 'waiting_for_answers', 'waiting_for_approval', 'weird']) add(`s-${s}`, s)
  add('dirty', 'delivered')
  writeFileSync(join(runs, 'dirty', 'worktree', 'f.txt'), 'changed\n')
  add('untracked', 'delivered')
  writeFileSync(join(runs, 'untracked', 'worktree', 'new.txt'), 'x\n')
  writeFileSync(join(runs, 'd1', 'run.artifacts.jsonl'), 'a\n')
  const ledger = readFileSync(join(runs, 'd1', 'run.state.jsonl'), 'utf8')
  const r = run(runs, ['--apply'])
  const m = byId(r)
  assert.equal(m.d1.action, 'pruned'); assert.equal(m.c1.action, 'pruned')
  assert.ok(!existsSync(join(runs, 'd1', 'worktree')))
  assert.ok(!existsSync(join(runs, 'c1', 'worktree')))
  assert.equal(readFileSync(join(runs, 'd1', 'run.state.jsonl'), 'utf8'), ledger)
  assert.ok(existsSync(join(runs, 'd1', 'run.jsonl')) && existsSync(join(runs, 'd1', 'run.artifacts.jsonl')))
  assert.ok(!git(repo, 'worktree', 'list').includes('/d1/worktree'))
  for (const id of ['f1', 's-running', 's-paused', 's-waiting_for_answers', 's-waiting_for_approval', 's-weird', 'dirty', 'untracked']) {
    assert.equal(m[id].action, 'skipped', id)
    assert.ok(existsSync(join(runs, id, 'worktree', 'f.txt')), id)
  }
  assert.equal(m.dirty.reason, 'uncommitted changes')
  assert.equal(readFileSync(join(runs, 'dirty', 'worktree', 'f.txt'), 'utf8'), 'changed\n')
  assert.ok(existsSync(join(runs, 'untracked', 'worktree', 'new.txt')))
  assert.equal(r.json.totals.reclaimed_bytes, r.json.totals.reclaimable_bytes)
})

test('include-failed and force', () => {
  const { runs, add } = gitFixture()
  add('f1', 'failed'); add('dirty', 'delivered')
  writeFileSync(join(runs, 'dirty', 'worktree', 'new.txt'), 'x\n')
  const r = run(runs, ['--apply', '--include-failed', '--force'])
  assert.equal(byId(r).f1.action, 'pruned')
  assert.equal(byId(r).dirty.action, 'pruned')
  assert.ok(!existsSync(join(runs, 'dirty', 'worktree')))
  assert.ok(existsSync(join(runs, 'dirty', 'run.jsonl')))
})

test('keep-latest preserves newest, ordering falls back to mtime', () => {
  const { runs, add } = gitFixture()
  add('a', 'delivered', { created_at: '2024-01-01T00:00:00Z' })
  add('b', 'delivered', { created_at: '2024-03-01T00:00:00Z' })
  add('c', 'delivered', { created_at: '2024-02-01T00:00:00Z' })
  let r = run(runs, ['--apply', '--keep-latest', '1'])
  assert.equal(byId(r).b.action, 'kept')
  assert.equal(byId(r).a.action, 'pruned'); assert.equal(byId(r).c.action, 'pruned')
  assert.ok(existsSync(join(runs, 'b', 'worktree')))
  const g = gitFixture()
  g.add('old', 'delivered'); g.add('new', 'delivered')
  utimesSync(join(g.runs, 'old'), new Date(2020, 0, 1), new Date(2020, 0, 1))
  utimesSync(join(g.runs, 'new'), new Date(2022, 0, 1), new Date(2022, 0, 1))
  r = run(g.runs, ['--apply', '--keep-latest', '1'])
  assert.equal(byId(r).new.action, 'kept')
  assert.equal(byId(r).old.action, 'pruned')
})

test('detached (non-git) worktree is removed with fs.rm; symlinked worktree refused', () => {
  const { root, runs } = fixture()
  const d = addRun(runs, 'plain', st('delivered'))
  writeFileSync(join(d, 'worktree', 'x.txt'), 'x')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'k')
  const e = addRun(runs, 'evil', st('delivered'), { worktree: false })
  symlinkSync(outside, join(e, 'worktree'))
  const r = run(runs, ['--apply'])
  assert.equal(byId(r).plain.action, 'pruned')
  assert.ok(!existsSync(join(d, 'worktree')))
  assert.equal(byId(r).evil.action, 'skipped')
  assert.equal(byId(r).evil.reason, 'unsafe path')
  assert.ok(existsSync(join(outside, 'keep.txt')))
})

test('apply re-verifies path: worktree swapped for symlink after planning is refused', () => {
  const { root, runs } = fixture()
  const d = addRun(runs, 'swap', st('delivered'))
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'k')
  const plan = planPrune({ runsDir: runs, apply: true })
  rmSync(join(d, 'worktree'), { recursive: true })
  symlinkSync(outside, join(d, 'worktree'))
  const report = applyPrune(plan, { apply: true })
  assert.equal(report.runs[0].action, 'skipped')
  assert.ok(existsSync(join(outside, 'keep.txt')))
})
