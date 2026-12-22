import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverRuby } from '../bridge.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/verify-workflow-parity.mjs')
const EXPORT = join(ROOT, 'scripts/export-studio-yaml.mjs')
const LIVE = join(ROOT, '.giraffe/config.yml')
const tmp = () => mkdtempSync(join(tmpdir(), 'wf-parity-'))
const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex')

const ruby = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
const skip = ruby ? false : 'Ruby 3.3+ not available'
const envWith = extra => ({ ...process.env, ...(ruby ? { GIRAFFE_TEST_RUBY: ruby } : {}), ...extra })
const run = (args, env = envWith({})) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env })
  let json = null
  try { json = JSON.parse(r.stdout) } catch { /* not json */ }
  return { status: r.status, out: r.stdout, err: r.stderr, json }
}
const noLeaks = r => {
  const all = r.out + r.err
  assert.ok(!all.includes(homedir()), 'home path leaked')
  assert.ok(!all.includes(ROOT), 'repo root leaked')
}

const form = (extra = {}) => ({
  id: 'w1', scope: 'user', parent: 'default', version: 3, digest: 'abc',
  name: 'Orca Giraffe', finish: 'DONE',
  settings: { 'DESC-SYNC': { attach_proof: true, evidence_sources: ['verification', 'validation'] } },
  nodes: [
    { id: 'w-n1', kind: 'tool', name: 'Skydive UI verify', before: 'VERIFY', after: [], tool: 'Skydive UI verify', inputs: {} },
    { id: 'w-n2', kind: 'custom', name: 'Check: it', before: 'PUBLISH', after: [], prompt: 'Check it' },
  ],
  edges: [], removed: [], loops: [], skips: [],
  ...extra,
})
const writeJson = (obj, name = 'studio.json') => {
  const p = join(tmp(), name)
  writeFileSync(p, JSON.stringify(obj))
  return p
}
const lib = (...forms) => Object.fromEntries(forms.map(f => [f.id, f]))
const liveText = readFileSync(LIVE, 'utf8')
const configWith = workflowYaml => {
  const p = join(tmp(), 'config.yml')
  writeFileSync(p, liveText.replace(/^instructions:\n(?:  - .*\n)+/m, 'instructions: []\n').replace(/^workflow:[\s\S]*$/m, workflowYaml))
  return p
}

test('live repo config passes with all ten fields', { skip }, () => {
  const before = sha(LIVE)
  const r = run(['--json'])
  assert.equal(r.status, 0, r.err)
  assert.equal(r.json.ok, true)
  assert.deepEqual(r.json.mismatches, [])
  assert.equal(r.json.fields.length, 10)
  assert.equal(r.json.pin?.ok, true)
  assert.match(r.json.pin?.digest || '', /^[0-9a-f]{64}$/)
  assert.equal(r.json.pin?.dangling_deps, 0)
  assert.equal(r.json.pin?.dangling_edges, 0)
  assert.equal(r.json.pin?.missing_inputs, 0)
  assert.equal(sha(LIVE), before)
  const h = run([])
  assert.equal(h.status, 0)
  assert.match(h.out, /^PASS/)
  assert.match(h.out, /pinned graph verified/)
})

test('graph pin pre-flight rejects missing tool inputs and dangling edge/after references', { skip }, () => {
  const missingInputs = configWith(
    liveText.slice(liveText.search(/^workflow:/m)).replace('    inputs: {}\n', '')
  )
  const r1 = run(['--config', missingInputs, '--json'])
  assert.equal(r1.status, 1)
  assert.equal(r1.json.ok, false)
  assert.match(r1.json.error, /inputs/i)
  noLeaks(r1)

  const danglingEdge = configWith(
    liveText.slice(liveText.search(/^workflow:/m)) + '\n  edges:\n  - from: NO_SUCH_NODE\n    to: PUBLISH\n'
  )
  const r2 = run(['--config', danglingEdge, '--json'])
  assert.equal(r2.status, 1)
  assert.equal(r2.json.ok, false)
  assert.match(r2.json.error, /unknown or removed step/i)
  noLeaks(r2)

  const danglingAfter = configWith(
    liveText.slice(liveText.search(/^workflow:/m)).replace('    after: []\n', '    after: [NO_SUCH_NODE]\n')
  )
  const r3 = run(['--config', danglingAfter, '--json'])
  assert.equal(r3.status, 1)
  assert.equal(r3.json.ok, false)
  assert.match(r3.json.error, /existing node/i)
  noLeaks(r3)
})

test('studio fixture exported through export-studio-yaml passes', { skip }, () => {
  const file = writeJson(lib(form(), form({ id: 'w2', name: 'Other', finish: 'PLAN', nodes: [], settings: {} })))
  const before = sha(file)
  const exported = spawnSync(process.execPath, [EXPORT, '--store', file, '--id', 'w1'], { encoding: 'utf8' })
  assert.equal(exported.status, 0, exported.stderr)
  for (const sel of ['w1', 'Orca Giraffe']) {
    const r = run(['--studio-file', file, '--config', LIVE, '--workflow', sel, '--json'])
    assert.equal(r.status, 0, r.err + r.out)
    assert.equal(r.json.ok, true)
  }
  assert.equal(sha(file), before)
})

test('custom edges, skips and loops pass', { skip }, () => {
  const f = form({
    edges: [{ from: 'w-n1', to: 'w-n2' }],
    skips: [{ node: 'REPRODUCE', reason: 'not needed here' }],
    loops: [{ trigger: 'VERIFY', target: 'BUILD', exit: 'trigger_passes', retries: 2 }],
  })
  const r = run(['--studio-file', writeJson(f), '--config', LIVE, '--json'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.json.ok, true)
})

test('--compare-config reports drift against the config', { skip }, () => {
  const r = run(['--studio-file', writeJson(form({ finish: 'PLAN', nodes: [], settings: {} })), '--compare-config', '--json'])
  assert.equal(r.status, 1)
  assert.equal(r.json.ok, false)
  assert.ok(r.json.mismatches.some(m => m.field === 'finish' && m.expected === 'PLAN' && m.actual === 'DONE'))
})

test('--workflow selects only the chosen workflow', { skip }, () => {
  const file = writeJson(lib(form(), form({ id: 'w2', name: 'Other', finish: 'PLAN', nodes: [], settings: {} })))
  const live = run(['--studio-file', file, '--workflow', 'w2', '--compare-config', '--json'])
  assert.equal(live.status, 1)
  const fields = live.json.mismatches.map(m => m.field)
  assert.ok(fields.includes('finish') && fields.includes('name'))
  const ok = run(['--studio-file', file, '--workflow', 'Orca Giraffe', '--json'])
  assert.equal(ok.status, 0, ok.err + ok.out)
})

test('missing id or name fails without substituting another workflow', { skip }, () => {
  const file = writeJson(lib(form(), form({ id: 'w2', name: 'Other' })))
  for (const sel of ['nope']) {
    const r = run(['--studio-file', file, '--workflow', sel])
    assert.equal(r.status, 1)
    assert.match(r.err, /Available: w1 \(Orca Giraffe\), w2 \(Other\)/)
  }
  const bare = run(['--studio-file', writeJson(form()), '--workflow', 'nope'])
  assert.equal(bare.status, 1)
  assert.match(bare.err, /does not match "nope"/)
  assert.equal(run(['--studio-file', writeJson(form()), '--workflow', 'w1']).status, 0)
  assert.equal(run(['--studio-file', file]).status, 1)
})

test('drift in the config workflow names the mismatched field', { skip }, () => {
  const cfg = configWith('workflow:\n  name: Orca Giraffe\n  finish: DONE\n  settings:\n    DESC-SYNC:\n      attach_proof: true\n      evidence_sources:\n      - verification\n      - validation\n  nodes: []\n')
  const bad = run(['--studio-file', writeJson(form({ finish: 'PLAN', nodes: [], settings: {} })), '--config', cfg, '--compare-config', '--json'])
  assert.equal(bad.status, 1)
  const fields = bad.json.mismatches.map(m => m.field)
  assert.ok(fields.includes('finish') && fields.includes('settings'))
  const human = run(['--studio-file', writeJson(form({ nodes: [], settings: {} })), '--config', cfg, '--compare-config'])
  assert.equal(human.status, 1)
  assert.match(human.out, /^FAIL/)
  assert.match(human.out, /settings|nodes/)
  const missing = run(['--studio-file', writeJson(form({ nodes: form().nodes.slice(0, 1) })), '--compare-config', '--json'])
  assert.equal(missing.status, 1)
  assert.ok(missing.json.mismatches.some(m => m.field === 'nodes'))
  const setting = run(['--studio-file', writeJson(form({ settings: { 'DESC-SYNC': { attach_proof: false } } })), '--compare-config', '--json'])
  assert.equal(setting.status, 1)
  assert.ok(setting.json.mismatches.some(m => m.field === 'settings'))
})

test('unknown keys fail naming the key; metadata keys pass', { skip }, () => {
  const cfg = configWith(liveText.slice(liveText.search(/^workflow:/m)).replace(/^workflow:\n/, 'workflow:\n  bogus_key: 1\n'))
  const a = run(['--config', cfg])
  assert.equal(a.status, 1)
  assert.match(a.err, /Unknown workflow key.*bogus_key/)
  const b = run(['--studio-file', writeJson(form({ mystery: true }))])
  assert.equal(b.status, 1)
  assert.match(b.err, /mystery/)
  const ok = run(['--studio-file', writeJson(form({ created_at: 'x', updated_at: 'y', base_digest: 'z', project_mode: 'a' }))])
  assert.equal(ok.status, 0, ok.err)
})

test('invalid YAML and uncompilable workflows fail plainly', { skip }, () => {
  const bad = join(tmp(), 'config.yml')
  writeFileSync(bad, 'workflow: [unclosed\n  : :\n')
  const a = run(['--config', bad])
  assert.equal(a.status, 1)
  assert.match(a.err, /^error: invalid configuration/)
  noLeaks(a)
  const cfg = configWith('workflow:\n  name: X\n  finish: NOT-A-STAGE\n  nodes: []\n')
  const b = run(['--config', cfg])
  assert.equal(b.status, 1)
  assert.match(b.err, /^error: /)
  noLeaks(b)
})

test('missing files, unknown flags and missing values fail cleanly', () => {
  const dir = tmp()
  for (const [args, re] of [
    [['--config', join(dir, 'nope.yml')], /Config file not found: nope\.yml/],
    [['--studio-file', join(dir, 'nope.json')], /Studio file not found: nope\.json/],
    [['--wat'], /Unknown argument --wat/],
    [['--config'], /--config requires a value/],
    [['--workflow'], /--workflow requires a value/],
  ]) {
    const r = run(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.err, re)
    noLeaks(r)
    assert.ok(!r.err.includes(dir))
  }
  const j = run(['--config', join(dir, 'nope.yml'), '--json'])
  assert.equal(j.json.ok, false)
  assert.match(j.json.error, /not found/)
})

test('missing Ruby fails with a clear message', () => {
  const r = spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT, encoding: 'utf8', env: { PATH: '/nonexistent', HOME: tmp() },
  })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Ruby 3\.3\+ required/)
})

test('command-like data is never executed', { skip }, () => {
  const marker = join(ROOT, 'pwned-marker')
  const f = form({ name: '$(touch pwned-marker); `touch pwned-marker`', nodes: [] })
  const r = run(['--studio-file', writeJson(f), '--json'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(existsSync(marker), false)
})

test('--compare-config passes against a config exported from the same Studio workflow', { skip }, () => {
  const file = writeJson(lib(form(), form({ id: 'w2', name: 'Other', finish: 'PLAN', nodes: [], settings: {} })))
  const exported = spawnSync(process.execPath, [EXPORT, '--store', file, '--id', 'w1'], { encoding: 'utf8' })
  assert.equal(exported.status, 0, exported.stderr)
  const cfg = configWith(exported.stdout)
  const cfgBefore = sha(cfg)
  const studioBefore = sha(file)
  const r = run(['--studio-file', file, '--workflow', 'w1', '--config', cfg, '--compare-config', '--json'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.json.ok, true)
  assert.deepEqual(r.json.mismatches, [])
  // The other workflow in the library differs, and is only compared when selected.
  const other = run(['--studio-file', file, '--workflow', 'w2', '--config', cfg, '--compare-config', '--json'])
  assert.equal(other.status, 1)
  assert.ok(other.json.mismatches.some(m => m.field === 'finish' && m.expected === 'PLAN' && m.actual === 'DONE'))
  assert.equal(sha(cfg), cfgBefore)
  assert.equal(sha(file), studioBefore)
})

test('a bare single-workflow object passes by id and by name', { skip }, () => {
  const file = writeJson(form())
  for (const sel of ['w1', 'Orca Giraffe']) {
    const r = run(['--studio-file', file, '--workflow', sel, '--json'])
    assert.equal(r.status, 0, r.err + r.out)
    assert.equal(r.json.ok, true)
  }
})

test('a drifted field reports expected and actual values in JSON', { skip }, () => {
  const r = run(['--studio-file', writeJson(form({ finish: 'PLAN', nodes: [], settings: {} })), '--compare-config', '--json'])
  assert.equal(r.status, 1)
  const m = r.json.mismatches.find(x => x.field === 'finish')
  assert.ok(m)
  assert.equal(m.expected, 'PLAN')
  assert.equal(m.actual, 'DONE')
  noLeaks(r)
})

test('a Ruby override pointing at a missing executable fails with a sanitized message', () => {
  const missing = join(tmp(), 'no-such-ruby')
  const r = run([], envWith({ GIRAFFE_TEST_RUBY: missing }))
  assert.equal(r.status, 1)
  assert.match(r.err, /^error: Ruby could not run/)
  assert.match(r.err, /Ruby 3\.3\+ required/)
  assert.ok(!r.err.includes(missing))
  noLeaks(r)
})

test('error output never contains home or system user paths', () => {
  const dir = tmp()
  const cases = [['--config', join(dir, 'x.yml')], ['--bogus'], ['--studio-file'], ['--studio-file', join(dir, 'x.json')]]
  for (const args of cases) {
    const r = run(args)
    assert.equal(r.status, 1)
    noLeaks(r)
    assert.ok(!/\/Users\/|\/home\//.test(r.out + r.err), args.join(' '))
  }
})

test('script source avoids shells, string exec, and hardcoded user paths', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  assert.ok(!/shell\s*:\s*true/.test(src))
  assert.ok(!/\bexec\s*\(/.test(src))
  assert.ok(!/\bexecSync\s*\(/.test(src))
  // The scrubber's pattern names these directories generically; strip it before scanning.
  const scanned = src.replace(/\(\?:Users\|home[^)]*\)/g, '')
  assert.ok(!/\/(?:Users|home)\/[A-Za-z]/.test(scanned))
})

test('finish-only config (as written by giraffe init) verifies using engine defaults', { skip }, () => {
  const r = run(['--config', configWith('workflow:\n  finish: VERIFY\n'), '--json'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.json.ok, true)
  noLeaks(r)
})

test('multiline custom prompt round-trips exactly and verifies', { skip }, () => {
  const prompt = 'Check the logs.\nRecord the result.'
  const f = form({ nodes: [{ id: 'w-n2', kind: 'custom', name: 'Check: it', before: 'PUBLISH', after: [], prompt }] })
  const file = writeJson(f)
  const r = run(['--studio-file', file, '--config', LIVE, '--json'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.json.ok, true)
  const ex = spawnSync(process.execPath, [EXPORT, '--store', writeJson(lib(f)), '--id', 'w1'], { encoding: 'utf8' })
  assert.equal(ex.status, 0, ex.stderr)
  assert.ok(ex.stdout.includes(JSON.stringify(prompt)))
  const bad = run(['--studio-file', writeJson(form({ name: 'a\nb' })), '--config', LIVE, '--json'])
  assert.equal(bad.status, 1)
})
