import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs, scanRuns, main, resolveRunsDir, sanitizeText, PruneError } from '../scripts/prune-runs.mjs'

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
  assert.equal(JSON.parse(o.s).runs[0].state, 'candidate')
  assert.equal(main(['--runs-dir', join(root, 'missing')], o, e), 1)
  assert.ok(!e.s.includes(root))
  assert.equal(sanitizeText('see /Users/someone/x now\u0007'), 'see <path> now')
  rmSync(root, { recursive: true, force: true })
})
