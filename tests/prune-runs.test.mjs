import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { readdirSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, utimesSync } from 'node:fs'
import { applyCompaction, planCompaction, planPrune, applyPrune, parseArgs, scanRuns, main, resolveRunsDir, sanitizeText, PruneError } from '../scripts/prune-runs.mjs'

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
  assert.deepEqual(parseArgs([]), { apply: false, dryRun: false, json: false, keepLatest: 0, includeFailed: false, compactState: false, force: false, runsDir: null, config: null })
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
  assert.throws(() => scanRuns(link), err => err instanceof PruneError && /symlinked runs directory/.test(err.message))
})

test('resolveRunsDir precedence', () => {
  const { root } = fixture()
  writeFileSync(join(root, '.giraffe', 'config.yml'), 'runs_dir: "out/r"\n')
  writeFileSync(join(root, 'cfg.json'), JSON.stringify({ runs_dir: 'jr' }))
  assert.equal(resolveRunsDir({ runsDir: '/x/y' }, root), '/x/y')
  assert.equal(resolveRunsDir({ config: '.giraffe/config.yml' }, root), join(root, '.giraffe', 'out/r'))
  writeFileSync(join(root, '.giraffe', 'q.yml'), '"runs_dir": rel\n')
  assert.equal(resolveRunsDir({ config: '.giraffe/q.yml' }, root), join(root, '.giraffe', 'rel'))
  writeFileSync(join(root, '.giraffe', 'flow.yml'), '{runs_dir: rel}\n')
  assert.throws(() => resolveRunsDir({ config: '.giraffe/flow.yml' }, root), PruneError)
  assert.equal(resolveRunsDir({ config: 'cfg.json' }, root), join(root, 'jr'))
  writeFileSync(join(root, '.giraffe', 'config.yaml'), 'name: x\n')
  assert.equal(resolveRunsDir({ config: '.giraffe/config.yaml' }, root), join(root, '.giraffe', 'runs'))
  assert.equal(resolveRunsDir({}, root), join(root, '.giraffe', 'runs'))
  writeFileSync(join(root, '.giraffe', 'init.yml'), '# Giraffe config\n# runs_dir defaults to .giraffe/runs\nname: x\n')
  assert.equal(resolveRunsDir({ config: '.giraffe/init.yml' }, root), join(root, '.giraffe', 'runs'))
  writeFileSync(join(root, '.giraffe', 'flow2.yml'), '# note\n{runs_dir: rel}\n')
  assert.throws(() => resolveRunsDir({ config: '.giraffe/flow2.yml' }, root), PruneError)
  writeFileSync(join(root, '.giraffe', 'flow3.yml'), '{repo: "../checkout #1", runs_dir: /srv/giraffe/archive}\n')
  assert.throws(() => resolveRunsDir({ config: '.giraffe/flow3.yml' }, root), PruneError)
  writeFileSync(join(root, '.giraffe', 'inline.yml'), 'repo: .. # runs_dir uses the default\nname: x\n')
  assert.equal(resolveRunsDir({ config: '.giraffe/inline.yml' }, root), join(root, '.giraffe', 'runs'))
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

const GIT_SKIP = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0 ? false : 'git is not available'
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

test('dry run reports candidates and changes nothing; output is deterministic', { skip: GIT_SKIP }, () => {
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

test('apply removes terminal worktrees via git, keeps ledgers, skips others', { skip: GIT_SKIP }, () => {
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

test('include-failed and force', { skip: GIT_SKIP }, () => {
  const { runs, add } = gitFixture()
  add('f1', 'failed'); add('dirty', 'delivered')
  writeFileSync(join(runs, 'dirty', 'worktree', 'new.txt'), 'x\n')
  const r = run(runs, ['--apply', '--include-failed', '--force'])
  assert.equal(byId(r).f1.action, 'pruned')
  assert.equal(byId(r).dirty.action, 'pruned')
  assert.ok(!existsSync(join(runs, 'dirty', 'worktree')))
  assert.ok(existsSync(join(runs, 'dirty', 'run.jsonl')))
})

test('keep-latest preserves newest, ordering falls back to mtime', { skip: GIT_SKIP }, () => {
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
  let r = run(runs, ['--apply'])
  assert.equal(byId(r).plain.action, 'skipped')
  assert.equal(byId(r).plain.reason, 'uncommitted changes')
  assert.ok(existsSync(join(d, 'worktree', 'x.txt')))
  r = run(runs, ['--apply', '--force'])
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
  // force bypasses the dirty check so only the path re-verification can refuse.
  const plan = planPrune({ runsDir: runs, apply: true, force: true })
  assert.equal(plan.items[0].action, 'candidate')
  rmSync(join(d, 'worktree'), { recursive: true })
  symlinkSync(outside, join(d, 'worktree'))
  const report = applyPrune(plan, { apply: true, force: true })
  assert.equal(report.runs[0].action, 'skipped')
  assert.equal(report.runs[0].reason, 'unsafe path')
  assert.ok(lstatSync(join(d, 'worktree')).isSymbolicLink())
  assert.ok(existsSync(join(outside, 'keep.txt')))
})

const SCRIPT = fileURLToPath(new URL('../scripts/prune-runs.mjs', import.meta.url))

function snapshot(dir, rel = '') {
  const out = {}
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${n}` : n
    const s = lstatSync(join(dir, r))
    if (s.isDirectory()) { out[r + '/'] = ''; Object.assign(out, snapshot(dir, r)) }
    else out[r] = s.isSymbolicLink() ? 'link' : readFileSync(join(dir, r), 'utf8')
  }
  return out
}
function richFixture() {
  const f = gitFixture()
  const mk = (id, status, extra) => {
    const d = f.add(id, status, extra)
    writeFileSync(join(d, 'worktree', 'big.bin'), 'x'.repeat(200000))
    git(join(d, 'worktree'), 'add', 'big.bin')
    git(join(d, 'worktree'), 'commit', '-q', '-m', 'big')
    mkdirSync(join(d, 'run.artifacts'))
    writeFileSync(join(d, 'run.artifacts', 'a.txt'), `art-${id}`)
    writeFileSync(join(d, 'run.artifacts.jsonl'), `{"id":"${id}"}\n`)
    mkdirSync(join(d, '.workflows'))
    writeFileSync(join(d, '.workflows', 'w.json'), '{}')
    return d
  }
  return { ...f, mk }
}
const nonWorktree = snap => Object.fromEntries(Object.entries(snap).filter(([k]) => !/(^|\/)worktree(\/|$)/.test(k)))

test('dry run leaves the whole tree identical and lists bytes', { skip: GIT_SKIP }, () => {
  const { runs, mk } = richFixture()
  mk('d1', 'delivered'); mk('c1', 'cancelled')
  const before = snapshot(runs)
  const r = run(runs, [])
  assert.deepEqual(snapshot(runs), before)
  assert.ok(byId(r).d1.bytes >= 200000 && byId(r).c1.bytes >= 200000)
  assert.equal(byId(r).d1.action, 'candidate')
})

test('apply keeps every non-worktree file byte-identical and git worktree list is clean', { skip: GIT_SKIP }, () => {
  const { runs, repo, mk, add } = richFixture()
  mk('d1', 'delivered'); mk('c1', 'cancelled'); mk('r1', 'running'); mk('f1', 'failed')
  const nostate = mk('nostate', 'delivered'); rmSync(join(nostate, 'run.state.jsonl'))
  const corrupt = mk('corrupt', 'delivered'); writeFileSync(join(corrupt, 'run.state.jsonl'), st('delivered') + 'garbage{\n')
  const before = nonWorktree(snapshot(runs))
  const r = run(runs, ['--apply'])
  assert.deepEqual(nonWorktree(snapshot(runs)), before)
  const list = git(repo, 'worktree', 'list', '--porcelain')
  assert.ok(!list.includes('/d1/worktree') && !list.includes('/c1/worktree'))
  assert.ok(list.includes('/r1/worktree') && list.includes('/f1/worktree'))
  assert.ok(!/prunable/.test(list))
  assert.equal(byId(r).d1.action, 'pruned')
  for (const id of ['r1', 'f1', 'corrupt']) assert.ok(existsSync(join(runs, id, 'worktree', 'big.bin')), id)
  assert.ok(existsSync(join(nostate, 'worktree')))
  assert.ok(!(byId(r).nostate && byId(r).nostate.action === 'pruned'))
})

test('force removes modified tracked and untracked worktrees; without force they stay', { skip: GIT_SKIP }, () => {
  const { runs, mk } = richFixture()
  mk('mod', 'delivered'); mk('unt', 'delivered')
  writeFileSync(join(runs, 'mod', 'worktree', 'f.txt'), 'edited\n')
  writeFileSync(join(runs, 'unt', 'worktree', 'n.txt'), 'n\n')
  let r = run(runs, ['--apply'])
  assert.equal(byId(r).mod.action, 'skipped'); assert.equal(byId(r).unt.action, 'skipped')
  assert.ok(byId(r).mod.reason && byId(r).unt.reason)
  r = run(runs, ['--apply', '--force'])
  assert.equal(byId(r).mod.action, 'pruned'); assert.equal(byId(r).unt.action, 'pruned')
  assert.ok(!existsSync(join(runs, 'mod', 'worktree')) && !existsSync(join(runs, 'unt', 'worktree')))
})

test('symlinked worktree, run dir and runs dir are refused; outside files intact', () => {
  const { root, runs } = fixture()
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'k')
  const a = addRun(runs, 'a', st('delivered'), { worktree: false })
  symlinkSync(outside, join(a, 'worktree'))
  const realRun = addRun(outside, 'victim', st('delivered'))
  writeFileSync(join(realRun, 'worktree', 'v.txt'), 'v')
  symlinkSync(realRun, join(runs, 'linkedrun'))
  const before = snapshot(outside)
  let r = run(runs, ['--apply', '--force'])
  assert.equal(byId(r).a.action, 'skipped')
  assert.equal(byId(r).linkedrun, undefined)
  assert.deepEqual(snapshot(outside), before)
  const linkRuns = join(root, 'linkruns')
  symlinkSync(runs, linkRuns)
  r = run(linkRuns, ['--apply'])
  assert.equal(r.code, 1)
  assert.ok(existsSync(join(runs, 'a')) && existsSync(join(realRun, 'worktree', 'v.txt')))
  assert.ok(!r.err.includes(root))
})

test('json output has documented keys and no temp or home paths in any stream', () => {
  const { root, runs } = fixture()
  addRun(runs, 'a', st('delivered'))
  const spawn = args => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  const one = spawn(['--runs-dir', runs, '--json'])
  const two = spawn(['--runs-dir', runs, '--json'])
  assert.equal(one.stdout, two.stdout)
  const j = JSON.parse(one.stdout)
  assert.deepEqual(Object.keys(j.totals), ['considered', 'pruned_or_candidates', 'skipped', 'reclaimable_bytes', 'reclaimed_bytes'])
  assert.deepEqual(Object.keys(j.runs[0]), ['run_id', 'status', 'created_at', 'action', 'reason', 'bytes'])
  const bad = [spawn(['--runs-dir', join(root, 'nope')]), spawn(['--keep-latest', '-1']), spawn(['--bogus']), spawn(['--runs-dir'])]
  for (const p of [one, two, ...bad]) {
    for (const text of [p.stdout, p.stderr]) {
      assert.ok(!text.includes(root), 'no temp path')
      assert.ok(!text.includes(homedir()), 'no home path')
    }
  }
  for (const p of bad) assert.equal(p.status, 1)
})

test('parseArgs rejects non-integer and missing values', () => {
  for (const bad of [['--keep-latest', 'abc'], ['--keep-latest', '2.0'], ['--keep-latest', ''], ['--config'], ['--runs-dir', '--json']]) {
    assert.throws(() => parseArgs(bad), PruneError, bad.join(' '))
  }
})

test('runs-dir discovery from JSON and YAML config drives the CLI', () => {
  const { root } = fixture()
  const custom = join(root, 'custom-runs')
  mkdirSync(custom)
  addRun(custom, 'a', st('delivered'))
  writeFileSync(join(root, 'c.json'), JSON.stringify({ runs_dir: custom }))
  writeFileSync(join(root, 'c.yml'), `name: x\nruns_dir: ${custom}\n`)
  for (const cfg of ['c.json', 'c.yml']) {
    const o = { s: '', write(x) { this.s += x } }
    assert.equal(main(['--config', join(root, cfg), '--json'], o, o), 0)
    assert.equal(JSON.parse(o.s).runs[0].run_id, 'a')
  }
})

test('unregistered git worktree directory falls back to removal', { skip: GIT_SKIP }, () => {
  const { runs, repo, add } = gitFixture()
  const d = add('gone', 'delivered')
  git(repo, 'worktree', 'prune')
  // make the registration stale by removing admin data, leaving a .git file pointing nowhere
  const adminDir = readFileSync(join(d, 'worktree', '.git'), 'utf8').trim().replace('gitdir: ', '')
  rmSync(adminDir, { recursive: true, force: true })
  const r = run(runs, ['--apply', '--force'])
  assert.equal(byId(r).gone.action, 'pruned')
  assert.ok(!existsSync(join(d, 'worktree')))
  assert.ok(existsSync(join(d, 'run.jsonl')))
})

test('git worktree prune leaves no stale entries after apply', { skip: GIT_SKIP }, () => {
  const { runs, repo, add } = gitFixture()
  add('a', 'delivered'); add('b', 'delivered')
  run(runs, ['--apply'])
  const list = git(repo, 'worktree', 'list', '--porcelain')
  assert.ok(!/prunable/.test(list))
  assert.equal(list.split('\n').filter(l => l.startsWith('worktree ')).length, 1)
})

test('apply never falls back to rm for locked or newly dirty registered worktrees', { skip: GIT_SKIP }, () => {
  const { runs, add } = gitFixture()
  const l = add('lock1', 'delivered'); const n = add('late1', 'delivered')
  git(join(l, 'worktree'), 'worktree', 'lock', join(l, 'worktree'))
  const plan = planPrune({ runsDir: runs })
  writeFileSync(join(n, 'worktree', 'late.txt'), 'new\n')
  const report = applyPrune(plan, { apply: true })
  assert.ok(existsSync(join(l, 'worktree', 'f.txt')))
  assert.ok(existsSync(join(n, 'worktree', 'late.txt')))
  assert.ok(report.runs.every(r => r.action !== 'pruned'))
})

test('untracked files are protected even when status.showUntrackedFiles=no', { skip: GIT_SKIP }, () => {
  const { runs, repo, add } = gitFixture()
  const d = add('hidden', 'delivered')
  git(repo, 'config', 'status.showUntrackedFiles', 'no')
  writeFileSync(join(d, 'worktree', 'scratch.txt'), 'x\n')
  let r = run(runs, ['--apply'])
  assert.equal(byId(r).hidden.action, 'skipped')
  assert.ok(existsSync(join(d, 'worktree', 'scratch.txt')))
  r = run(runs, ['--apply', '--force'])
  assert.equal(byId(r).hidden.action, 'pruned')
})

test('dry run does not write git metadata (index stays byte-identical)', { skip: GIT_SKIP }, () => {
  const { runs, repo, add } = gitFixture()
  const d = add('d1', 'delivered')
  const wt = join(d, 'worktree')
  // Make cached stat info stale so a locking `git status` would refresh and rewrite the index.
  const later = new Date(Date.now() + 5000)
  utimesSync(join(wt, 'f.txt'), later, later)
  const gitdir = join(repo, '.git', 'worktrees')
  const meta = () => {
    const out = {}
    for (const n of readdirSync(gitdir)) {
      for (const f of readdirSync(join(gitdir, n)).sort()) {
        const p = join(gitdir, n, f)
        out[`${n}/${f}`] = lstatSync(p).isFile() ? readFileSync(p).toString('hex') : 'dir'
      }
    }
    return out
  }
  const before = meta()
  const r = run(runs, [])
  assert.equal(byId(r).d1.action, 'candidate')
  assert.deepEqual(meta(), before)
})

test('planCompaction plans terminal runs independent of worktrees', () => {
  const { runs } = fixture()
  const snap = (status, extra = {}) => `${JSON.stringify({ status: 'running' })}\n\n${JSON.stringify({ status, ...extra })}\n`
  addRun(runs, 'old', snap('delivered', { created_at: '2024-01-01T00:00:00Z' }), { worktree: false })
  addRun(runs, 'new', snap('cancelled', { created_at: '2024-02-01T00:00:00Z' }), { worktree: false })
  addRun(runs, 'one', `${JSON.stringify({ status: 'delivered' })}\n`)
  addRun(runs, 'run', snap('running'))
  addRun(runs, 'wait', snap('waiting_for_approval'))
  addRun(runs, 'bad', `${JSON.stringify({ status: 'delivered' })}\n{"status":"deliv`)
  addRun(runs, 'empty', '\n')
  addRun(runs, 'arr', '{}\n[1]\n')
  addRun(runs, 'fail', snap('failed'))
  addRun(runs, 'rev', snap('delivered', { workflow_revision: { revision: 2, parent_revision_id: 'x' } }))
  addRun(runs, 'rev1', snap('delivered', { workflow_revision: { revision: 1, parent_revision_id: null } }))
  const by = plan => Object.fromEntries(plan.items.map(i => [i.run_id, i]))
  let p = by(planCompaction({ runsDir: runs }))
  const finalNew = JSON.stringify({ status: 'cancelled', created_at: '2024-02-01T00:00:00Z' })
  assert.equal(p.new.action, 'candidate')
  assert.equal(p.new.reason, null)
  assert.equal(p.new.line_count, 2)
  assert.equal(p.new.bytes_after, finalNew.length + 1)
  assert.equal(p.new.bytes_saved, p.new.bytes_before - p.new.bytes_after)
  assert.equal(p.new.finalLine, finalNew)
  assert.equal(p.old.action, 'candidate')
  assert.equal(p.one.reason, 'already compact')
  assert.equal(p.run.action, 'skipped')
  assert.equal(p.wait.action, 'skipped')
  assert.equal(p.bad.reason, 'malformed final line')
  assert.equal(p.bad.finalLine, null)
  assert.equal(p.empty.reason, 'empty state')
  assert.equal(p.arr.reason, 'final line not an object')
  assert.match(p.fail.reason, /not eligible/)
  assert.equal(p.rev.reason, 'workflow revision history needed')
  assert.equal(p.rev1.action, 'candidate')
  assert.equal(by(planCompaction({ runsDir: runs, includeFailed: true })).fail.action, 'candidate')
  p = by(planCompaction({ runsDir: runs, keepLatest: 1 }))
  // 'rev1' and 'one' have no created_at so rank by mtime (newest); the oldest-dated runs stay candidates
  const kept = Object.values(p).filter(i => i.reason === 'kept by --keep-latest')
  assert.equal(kept.length, 1)
  assert.equal(kept[0].action, 'skipped')
  assert.equal(p.old.action, 'candidate')
})

test('applyCompaction rewrites atomically, safely, and cleans up on failure', () => {
  const { runs, root } = fixture()
  const fin = JSON.stringify({ status: 'delivered', created_at: '2024-01-01T00:00:00Z' })
  const mk = (id, state) => { const d = addRun(runs, id, state, { worktree: false }); writeFileSync(join(d, 'run.artifacts.jsonl'), 'a\n'); return d }
  const multi = `${JSON.stringify({ status: 'running' })}\n${fin}\n`
  const good = mk('good', multi)
  const boom = mk('boom', multi)
  const link = mk('link', multi)
  const outside = join(root, 'outside.jsonl')
  writeFileSync(outside, multi)
  const before = readFileSync(join(good, 'run.jsonl'))
  const plan = planCompaction({ runsDir: runs })
  const by = p => Object.fromEntries(p.items.map(i => [i.run_id, i]))
  assert.equal(by(plan).good.action, 'candidate')
  // dry-run: untouched
  applyCompaction(plan, { apply: false })
  assert.equal(readFileSync(join(good, 'run.state.jsonl'), 'utf8'), multi)
  // simulate failure only for 'boom'
  const hooks = { beforeRename: tmp => { if (tmp.includes(`${sep}boom${sep}`)) throw new Error(`fail ${tmp}`) } }
  // symlink swapped in after planning
  const plan2 = planCompaction({ runsDir: runs })
  assert.equal(by(plan2).link.action, 'candidate')
  rmSync(join(link, 'run.state.jsonl')); symlinkSync(outside, join(link, 'run.state.jsonl'))
  applyCompaction(plan2, { apply: true, hooks })
  const r = by(plan2)
  assert.equal(r.good.action, 'compacted')
  assert.equal(readFileSync(join(good, 'run.state.jsonl'), 'utf8'), `${fin}\n`)
  assert.equal(lstatSync(join(good, 'run.state.jsonl')).mode & 0o777, 0o600)
  assert.deepEqual(readFileSync(join(good, 'run.jsonl')), before)
  assert.deepEqual(readdirSync(good).sort(), ['run.artifacts.jsonl', 'run.jsonl', 'run.state.jsonl'])
  assert.equal(r.boom.action, 'skipped')
  assert.equal(readFileSync(join(boom, 'run.state.jsonl'), 'utf8'), multi)
  assert.deepEqual(readdirSync(boom).sort(), ['run.artifacts.jsonl', 'run.jsonl', 'run.state.jsonl'])
  assert.equal(r.link.action, 'skipped')
  assert.equal(r.link.reason, 'unsafe path')
  assert.equal(lstatSync(join(link, 'run.state.jsonl')).isSymbolicLink(), true)
  assert.equal(readFileSync(outside, 'utf8'), multi)
  assert.equal(r.boom.reason, 'compaction failed')
})

// ---- --compact-state CLI behaviour ----
const finalOf = (status, extra = {}) => JSON.stringify({ status, ...extra })
// Multi-line state: several distinct intermediate snapshots, then the final row.
function multi(status, extra = {}, n = 4) {
  const rows = []
  for (let i = 0; i < n; i++) rows.push(JSON.stringify({ status: 'running', snapshot: `intermediate-marker-${i}`, pad: 'p'.repeat(200) }))
  return `${rows.join('\n')}\n${finalOf(status, extra)}\n`
}
function addCompactRun(runs, id, status, extra = {}, opts = {}) {
  const d = addRun(runs, id, opts.state ?? multi(status, extra), { worktree: false })
  writeFileSync(join(d, 'run.jsonl'), `{"event":"${id}"}\n{"event":"more"}\n`)
  writeFileSync(join(d, 'run.artifacts.jsonl'), `{"id":"${id}"}\n`)
  mkdirSync(join(d, 'run.artifacts'))
  writeFileSync(join(d, 'run.artifacts', 'a.txt'), `art-${id}`)
  mkdirSync(join(d, '.workflows'))
  writeFileSync(join(d, '.workflows', 'w.json'), '{}')
  return d
}
const stateOf = d => readFileSync(join(d, 'run.state.jsonl'), 'utf8')
const cById = r => Object.fromEntries(r.json.state_compaction.runs.map(x => [x.run_id, x]))

test('without --compact-state multi-line state is byte-identical and JSON has no state_compaction', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'd1', 'delivered')
  const before = snapshot(runs)
  for (const args of [[], ['--apply']]) {
    const r = run(runs, args)
    assert.equal(r.code, 0)
    assert.ok(!('state_compaction' in r.json))
    assert.deepEqual(Object.keys(r.json), ['mode', 'totals', 'runs'])
  }
  assert.deepEqual(snapshot(runs), before)
  assert.equal(stateOf(d).split('\n').length, 6)
})

test('compact dry run reports sizes and line counts and changes nothing', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'd1', 'delivered', { created_at: '2024-01-01T00:00:00Z' })
  addCompactRun(runs, 'c1', 'cancelled')
  const before = snapshot(runs)
  const original = Buffer.byteLength(stateOf(d))
  const r = run(runs, ['--compact-state'])
  assert.equal(r.code, 0)
  assert.equal(r.json.mode, 'dry-run')
  assert.deepEqual(Object.keys(r.json), ['mode', 'totals', 'runs', 'state_compaction'])
  const row = cById(r).d1
  const fin = finalOf('delivered', { created_at: '2024-01-01T00:00:00Z' })
  assert.deepEqual(Object.keys(row), ['run_id', 'status', 'action', 'reason', 'bytes_before', 'bytes_after', 'bytes_saved', 'line_count'])
  assert.equal(row.action, 'candidate')
  assert.equal(row.reason, null)
  assert.equal(row.status, 'delivered')
  assert.equal(row.line_count, 5)
  assert.equal(row.bytes_before, original)
  assert.equal(row.bytes_after, Buffer.byteLength(fin) + 1)
  assert.equal(row.bytes_saved, original - row.bytes_after)
  const t = r.json.state_compaction.totals
  assert.deepEqual(Object.keys(t), ['considered', 'compacted_or_candidates', 'skipped', 'bytes_before', 'bytes_after', 'reclaimable_bytes', 'reclaimed_bytes'])
  assert.equal(t.compacted_or_candidates, 2)
  assert.equal(t.reclaimable_bytes, t.bytes_before - t.bytes_after)
  assert.equal(t.reclaimed_bytes, 0)
  assert.deepEqual(snapshot(runs), before)
})

test('compact apply shrinks delivered and cancelled to the exact final line only', () => {
  const { runs } = fixture()
  const a = addCompactRun(runs, 'd1', 'delivered', { created_at: '2024-01-01T00:00:00Z' })
  const b = addCompactRun(runs, 'c1', 'cancelled')
  const before = snapshot(runs)
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(r.code, 0)
  assert.equal(stateOf(a), `${finalOf('delivered', { created_at: '2024-01-01T00:00:00Z' })}\n`)
  assert.equal(stateOf(b), `${finalOf('cancelled')}\n`)
  assert.equal(cById(r).d1.action, 'compacted')
  assert.equal(cById(r).c1.action, 'compacted')
  assert.equal(r.json.state_compaction.totals.reclaimed_bytes, r.json.state_compaction.totals.reclaimable_bytes)
  assert.ok(r.json.state_compaction.totals.reclaimed_bytes > 0)
  const after = snapshot(runs)
  for (const k of Object.keys(before)) if (!k.endsWith('run.state.jsonl')) assert.equal(after[k], before[k], k)
  assert.deepEqual(Object.keys(after), Object.keys(before), 'no temp files or backups')
  for (const d of [a, b]) {
    assert.equal(lstatSync(join(d, 'run.state.jsonl')).mode & 0o777, 0o600)
    assert.ok(!Object.values(snapshot(d)).some(v => v.includes('intermediate-marker')))
    assert.ok(!readdirSync(d).some(n => /tmp|bak|orig|\.~/.test(n)))
  }
  assert.ok(!r.out.includes('intermediate-marker'))
  // idempotent: second run reports already compact
  const again = run(runs, ['--compact-state', '--apply'])
  assert.equal(cById(again).d1.reason, 'already compact')
  assert.equal(cById(again).d1.action, 'skipped')
})

test('already-compact one-line file is skipped untouched', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'one', 'delivered', {}, { state: `${finalOf('delivered')}\n` })
  const before = snapshot(runs)
  const mtime = lstatSync(join(d, 'run.state.jsonl')).mtimeMs
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(cById(r).one.reason, 'already compact')
  assert.equal(cById(r).one.action, 'skipped')
  assert.deepEqual(snapshot(runs), before)
  assert.equal(lstatSync(join(d, 'run.state.jsonl')).mtimeMs, mtime)
})

test('non-terminal, missing and unknown statuses are never compacted', () => {
  const { runs } = fixture()
  for (const s of ['running', 'paused', 'waiting_for_answers', 'waiting_for_approval', 'weird']) addCompactRun(runs, `s-${s}`, s)
  addCompactRun(runs, 'nostatus', 'x', {}, { state: `{"a":1}\n{"x":1}\n` })
  const before = snapshot(runs)
  const r = run(runs, ['--compact-state', '--apply', '--include-failed'])
  assert.deepEqual(snapshot(runs), before)
  for (const id of ['s-running', 's-paused', 's-waiting_for_answers', 's-waiting_for_approval', 's-weird', 'nostatus']) {
    assert.equal(cById(r)[id].action, 'skipped', id)
    assert.ok(cById(r)[id].reason, id)
  }
  assert.equal(cById(r).nostatus.reason, 'missing status')
})

test('failed runs compact only with --include-failed', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'f1', 'failed')
  const before = stateOf(d)
  let r = run(runs, ['--compact-state', '--apply'])
  assert.equal(cById(r).f1.action, 'skipped')
  assert.equal(stateOf(d), before)
  r = run(runs, ['--compact-state', '--apply', '--include-failed'])
  assert.equal(cById(r).f1.action, 'compacted')
  assert.equal(stateOf(d), `${finalOf('failed')}\n`)
})

test('--keep-latest 1 keeps the newest eligible run; omitted compacts all', () => {
  const { runs } = fixture()
  const mk = () => {
    addCompactRun(runs, 'a', 'delivered', { created_at: '2024-01-01T00:00:00Z' })
    addCompactRun(runs, 'b', 'delivered', { created_at: '2024-03-01T00:00:00Z' })
    addCompactRun(runs, 'c', 'cancelled', { created_at: '2024-02-01T00:00:00Z' })
  }
  mk()
  const b = stateOf(join(runs, 'b'))
  let r = run(runs, ['--compact-state', '--apply', '--keep-latest', '1'])
  assert.equal(cById(r).b.action, 'skipped')
  assert.equal(cById(r).b.reason, 'kept by --keep-latest')
  assert.equal(stateOf(join(runs, 'b')), b)
  assert.equal(cById(r).a.action, 'compacted')
  assert.equal(cById(r).c.action, 'compacted')
  rmSync(runs, { recursive: true }); mkdirSync(runs); mk()
  r = run(runs, ['--compact-state', '--apply'])
  for (const id of ['a', 'b', 'c']) assert.equal(cById(r)[id].action, 'compacted', id)
})

test('corrupt, truncated, empty and non-terminal final lines are refused and not copied', () => {
  const { runs } = fixture()
  const secret = 'SECRET-BROKEN-TEXT'
  const head = `${finalOf('running')}\n`
  const cases = {
    corrupt: `${head}{not json ${secret}\n`,
    truncated: `${head}{"status":"delivered","x":"${secret}`,
    empty: '\n\n',
    nonterm: `${finalOf('delivered')}\n${finalOf('running', { x: secret })}\n`,
    array: `${head}[1,"${secret}"]\n`
  }
  for (const [id, state] of Object.entries(cases)) addCompactRun(runs, id, 'x', {}, { state })
  const before = snapshot(runs)
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(r.code, 0)
  assert.deepEqual(snapshot(runs), before)
  for (const id of Object.keys(cases)) {
    assert.equal(cById(r)[id].action, 'skipped', id)
    assert.ok(cById(r)[id].reason, id)
  }
  assert.ok(!r.out.includes(secret))
})

test('symlinked run.state.jsonl pointing outside the run is refused; target untouched', () => {
  const { root, runs } = fixture()
  const d = addCompactRun(runs, 'link', 'delivered')
  const outside = join(root, 'outside.jsonl')
  const content = multi('delivered')
  writeFileSync(outside, content)
  rmSync(join(d, 'run.state.jsonl'))
  symlinkSync(outside, join(d, 'run.state.jsonl'))
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(r.code, 0)
  assert.ok(lstatSync(join(d, 'run.state.jsonl')).isSymbolicLink())
  assert.equal(readFileSync(outside, 'utf8'), content)
  assert.ok(!cById(r).link || cById(r).link.action !== 'compacted')
})

test('workflow revision with a parent is skipped; revision 1 compacts', () => {
  const { runs } = fixture()
  const rev = addCompactRun(runs, 'rev', 'delivered', { workflow_revision: { revision: 2, parent_revision_id: 'p' } })
  addCompactRun(runs, 'rev1', 'delivered', { workflow_revision: { revision: 1, parent_revision_id: null } })
  const before = stateOf(rev)
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(cById(r).rev.action, 'skipped')
  assert.equal(cById(r).rev.reason, 'workflow revision history needed')
  assert.equal(stateOf(rev), before)
  assert.equal(cById(r).rev1.action, 'compacted')
})

test('a write failure leaves the original intact with no leftover temp file', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'boom', 'delivered')
  const before = snapshot(runs)
  const plan = planCompaction({ runsDir: runs })
  applyCompaction(plan, { apply: true, hooks: { beforeRename: () => { throw new Error('simulated') } } })
  assert.equal(plan.items[0].action, 'skipped')
  assert.deepEqual(snapshot(runs), before)
  assert.ok(!readdirSync(d).some(n => n.endsWith('.tmp')))
})

test('compact output never contains home or temp paths, including in text mode and errors', () => {
  const { root, runs } = fixture()
  addCompactRun(runs, 'd1', 'delivered')
  addCompactRun(runs, 'bad', 'x', {}, { state: '{"a":1}\nnot json\n' })
  const spawn = args => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  const outs = [
    spawn(['--runs-dir', runs, '--compact-state', '--json']),
    spawn(['--runs-dir', runs, '--compact-state', '--apply']),
    spawn(['--runs-dir', join(root, 'nope'), '--compact-state'])
  ]
  assert.match(outs[1].stdout, /state compaction: considered 2/)
  for (const p of outs) for (const text of [p.stdout, p.stderr]) {
    assert.ok(!text.includes(root), 'no temp path')
    assert.ok(!text.includes(homedir()), 'no home path')
  }
})

test('compaction works for a run with no worktree directory', () => {
  const { runs } = fixture()
  const d = addCompactRun(runs, 'nowt', 'delivered')
  assert.ok(!existsSync(join(d, 'worktree')))
  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(cById(r).nowt.action, 'compacted')
  assert.equal(stateOf(d), `${finalOf('delivered')}\n`)
})

// ---- bundled giraffe-rb compatibility ----
test('bundled giraffe-rb reads a compacted terminal run identically (runs + observe)', async t => {
  const { discoverRuby } = await import('../bridge.mjs')
  const ruby = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
  if (!ruby) return t.skip('Ruby 3.3+ not available')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const gems = ['hana', 'json_schemer', 'regexp_parser', 'simpleidn']
  const rubylib = [join(root, 'vendor/giraffe-rb/lib'), ...gems.map(g => join(root, 'vendor/gems', g, 'lib'))].join(':')
  const env = { ...process.env, RUBYLIB: rubylib }
  for (const k of ['BUNDLE_GEMFILE', 'RUBYOPT', 'GEM_HOME', 'GEM_PATH']) delete env[k]
  const cli = join(root, 'vendor/giraffe-rb/bin/giraffe')
  const giraffe = (...args) => {
    const r = spawnSync(ruby, [cli, ...args], { encoding: 'utf8', env, cwd: root })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }

  const { runs } = fixture()
  const id = '11111111-1111-4111-8111-111111111111'
  const d = join(runs, id)
  mkdirSync(d)
  const base = { version: 1, run_id: id, session: `giraffe-${id}`, config: {}, ticket: { id: 'T-1', title: 'compat' }, questions: [], answers: {}, runtime: {}, created_at: '2025-01-01T00:00:00.000000Z', error: null }
  const rows = [1, 2, 3].map(revision => ({ ...base, revision, status: 'running' })).concat({ ...base, revision: 4, status: 'delivered' })
  writeFileSync(join(d, 'run.state.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  // Let the bundled engine write a valid event log for the run.
  const emit = spawnSync(ruby, ['-e', 'require "giraffe"; require "giraffe/local_store"; p, i = ARGV; Giraffe::LocalStore.new(path: p, run_id: i).event_log.emit(p, run_id: i, session: "giraffe-#{i}", payload: {"e" => "run_start", "entry" => "ticket", "ticket" => "T-1"})', join(d, 'run.jsonl'), id], { encoding: 'utf8', env })
  assert.equal(emit.status, 0, emit.stderr)

  const view = () => {
    const list = giraffe('runs', '--runs-dir', runs, '--json')
    const obs = giraffe('observe', id, '--runs-dir', runs)
    return { row: list.runs.find(r => r.run_id === id), obs }
  }
  const before = view()
  const eventLog = readFileSync(join(d, 'run.jsonl'), 'utf8')
  assert.equal(readFileSync(join(d, 'run.state.jsonl'), 'utf8').trim().split('\n').length, 4)

  const r = run(runs, ['--compact-state', '--apply'])
  assert.equal(r.code, 0, r.err)
  assert.equal(cById(r)[id].action, 'compacted')
  assert.equal(readFileSync(join(d, 'run.state.jsonl'), 'utf8'), JSON.stringify(rows[3]) + '\n')
  assert.equal(readFileSync(join(d, 'run.jsonl'), 'utf8'), eventLog)

  const after = view()
  for (const k of ['run_id', 'status']) assert.equal(after.row[k], before.row[k])
  assert.equal(after.row.status, 'delivered')
  const entry = o => o.obs.runs.find(x => x.run_id === id)
  assert.equal(entry(after).revision, entry(before).revision)
  assert.equal(entry(after).revision, 4)
  assert.deepEqual(after.obs.run, before.obs.run)
  assert.deepEqual(after.obs, before.obs)
})

test('compaction streams large journals and keeps exact final line across read chunks', () => {
  const { runs } = fixture()
  const filler = JSON.stringify({ status: 'running', pad: 'é'.repeat(70000) })
  const finalLine = JSON.stringify({ status: 'delivered', note: 'ü€'.repeat(100) })
  // ~20 MB of history so lines straddle the 1 MiB read chunks
  const body = `${filler}\n\n`.repeat(150) + `${finalLine}\n\n`
  const dir = addRun(runs, 'big', body, { worktree: false })
  const plan = planCompaction({ runsDir: runs })
  const [item] = plan.items
  assert.equal(item.action, 'candidate')
  assert.equal(item.line_count, 151)
  assert.equal(item.bytes_before, Buffer.byteLength(body))
  assert.equal(item.bytes_after, Buffer.byteLength(finalLine) + 1)
  applyCompaction(plan, { apply: true })
  assert.equal(readFileSync(join(dir, 'run.state.jsonl'), 'utf8'), `${finalLine}\n`)
})

test('planCompaction drops final-line text for runs that will not be rewritten', () => {
  const { runs } = fixture()
  addRun(runs, 'run1', st('running'), { worktree: false })
  addRun(runs, 'old', st('delivered', { created_at: '2024-01-01T00:00:00Z' }), { worktree: false })
  addRun(runs, 'new', st('delivered', { created_at: '2025-01-01T00:00:00Z' }), { worktree: false })
  const { items } = planCompaction({ runsDir: runs, keepLatest: 1 })
  for (const i of items) assert.equal(i.finalLine !== null, i.action === 'candidate', i.run_id)
})
