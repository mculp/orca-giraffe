import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverRuby } from '../bridge.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/check-bundle-integrity.mjs')
const NAMES = ['revision_match', 'no_native_extensions', 'privacy_wall', 'clean_rubylib_boot', 'selector_shim']
const SHA = 'a'.repeat(40)

const ruby = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
const skip = ruby ? false : 'Ruby 3.3+ not available'

const made = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'bundle-integrity-')); made.push(d); return d }
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

const run = (args, env = {}) => {
  const e = { ...process.env, ...(ruby ? { GIRAFFE_TEST_RUBY: ruby } : {}), ...env }
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env: e })
  let json = null
  try { json = JSON.parse(r.stdout) } catch { /* human output */ }
  return { status: r.status, out: r.stdout, err: r.stderr, json }
}
const check = (r, name) => r.json.checks.find(c => c.name === name)
const noLeaks = (r, ...extra) => {
  const all = r.out + r.err
  assert.ok(!all.includes(homedir()), 'home path leaked')
  assert.ok(!all.includes(ROOT), 'repo root leaked')
  for (const x of extra) assert.ok(!all.includes(x), `leaked ${x}`)
  assert.ok(!/\/(?:Users|home)\/(?!(?:example|someone|test|user|dev|alice|bob|runner|fixture)\/)/.test(all), 'user path in output')
}

const put = (repo, relPath, text = '') => {
  const p = join(repo, relPath)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
  return p
}
const STUB_OK = `#!/usr/bin/env ruby\nputs '{"ok":true,"detected":{"stack":"orca_plugin"}}'\n`
const SELECTOR_STUB_OK = `#!/usr/bin/env sh\necho "Usage: giraffe-auspecs-selector [options]"\nexit 0\n`
const fixture = ({ rev = SHA, manifest = SHA, stub = STUB_OK, selector = SELECTOR_STUB_OK, selectorPath = 'vendor/giraffe-rb/scripts/bin/giraffe-auspecs-selector', selectorMode = 0o755 } = {}) => {
  const repo = tmp()
  if (rev !== null) put(repo, 'core-revision', `${rev}\n`)
  if (manifest !== null) put(repo, 'vendor/manifest.json', JSON.stringify({ core_revision: manifest }))
  if (stub !== null) put(repo, 'vendor/giraffe-rb/bin/giraffe', stub)
  if (selector !== null) {
    const sp = put(repo, selectorPath, selector)
    chmodSync(sp, selectorMode)
  }
  mkdirSync(join(repo, 'vendor/gems'), { recursive: true })
  mkdirSync(join(repo, 'vendor/giraffe-rb/lib'), { recursive: true })
  for (const g of ['json_schemer', 'hana', 'regexp_parser', 'simpleidn']) mkdirSync(join(repo, 'vendor/gems', g, 'lib'), { recursive: true })
  return repo
}
// Test tokens are assembled at runtime so this file never matches its own scan.
const homeToken = (user = 'jd' + 'oe') => ['', 'Us' + 'ers', user, 'secret'].join('/')
const ticketToken = () => ['A', 'IE', '-', '123'].join('')

test('live repo passes via CLI with all four checks ok', { skip }, () => {
  const r = run(['--json'])
  assert.equal(r.status, 0, r.out + r.err)
  assert.equal(r.json.ok, true)
  assert.deepEqual(r.json.checks.map(c => c.name), NAMES)
  for (const c of r.json.checks) assert.equal(c.ok, true, `${c.name}: ${c.summary}`)
  assert.notEqual(check(r, 'clean_rubylib_boot').details.stack, 'ruby')
  noLeaks(r)
})

test('revision_match fails for mismatch, short, uppercase, and missing launcher', () => {
  const cases = {
    mismatch: fixture({ manifest: 'b'.repeat(40) }),
    short: fixture({ rev: 'abc123', manifest: 'abc123' }),
    uppercase: fixture({ rev: 'A'.repeat(40), manifest: 'A'.repeat(40) }),
    nolauncher: fixture({ stub: null }),
  }
  for (const [label, repo] of Object.entries(cases)) {
    const r = run(['--repo', repo, '--json'])
    assert.equal(r.status, 1, label)
    const c = check(r, 'revision_match')
    assert.equal(c.ok, false, label)
    assert.ok(c.details.violations.length > 0, label)
    noLeaks(r, repo)
  }
  const missing = run(['--repo', cases.nolauncher, '--json'])
  assert.deepEqual(check(missing, 'revision_match').details.violations, ['vendor/giraffe-rb/bin/giraffe: missing or not a regular file'])
})

test('revision_match passes on a consistent fixture', () => {
  const r = run(['--repo', fixture(), '--json'])
  assert.equal(check(r, 'revision_match').ok, true)
})

test('no_native_extensions reports .so and mixed-case extconf.rb by relative path', () => {
  const repo = fixture()
  put(repo, 'vendor/gems/foo/lib/foo.so', 'x')
  put(repo, 'vendor/gems/foo/ext/ExtConf.RB', 'x')
  put(repo, 'vendor/gems/foo/lib/ok.rb', 'x')
  const r = run(['--repo', repo, '--json'])
  assert.equal(r.status, 1)
  const c = check(r, 'no_native_extensions')
  assert.equal(c.ok, false)
  assert.deepEqual(c.details.violations.map(v => v.split(':')[0]).sort(), ['vendor/gems/foo/ext/ExtConf.RB', 'vendor/gems/foo/lib/foo.so'])
  noLeaks(r, repo)
})

test('no_native_extensions rejects an escaping symlink without following it', () => {
  const repo = fixture()
  const outside = tmp()
  put(outside, 'evil.so', 'x')
  symlinkSync(outside, join(repo, 'vendor/gems/link'))
  const r = run(['--repo', repo, '--json'])
  const c = check(r, 'no_native_extensions')
  assert.equal(c.ok, false)
  assert.deepEqual(c.details.violations, ['vendor/gems/link: symlink escapes vendor/gems'])
  assert.ok(!r.out.includes('evil.so'))
  noLeaks(r, repo, outside)
})

test('privacy_wall reports leaked home path and ticket token with file and line', () => {
  const repo = fixture()
  put(repo, 'scripts/a.mjs', `// ok\nconst p = '${homeToken()}'\n`)
  put(repo, 'tests/b.test.mjs', `x\n\n// ${ticketToken()} here\n`)
  put(repo, 'README.md', `see ${['', 'ho' + 'me', 'corpuser', 'work'].join('/')}\n`)
  const r = run(['--repo', repo, '--json'])
  assert.equal(r.status, 1)
  const c = check(r, 'privacy_wall')
  assert.equal(c.ok, false)
  assert.deepEqual([...c.details.violations].sort(), [
    'README.md:1: hardcoded local user home path',
    'scripts/a.mjs:2: hardcoded local user home path',
    'tests/b.test.mjs:3: private ticket prefix',
  ])
  noLeaks(r, repo)
})

test('privacy_wall accepts safe placeholder users and skips NUL-containing files', () => {
  const repo = fixture()
  for (const u of ['example', 'someone', 'test', 'user', 'dev', 'alice', 'bob', 'runner', 'fixture']) {
    put(repo, `tests/${u}.txt`, `/Users/${u}/x and /home/${u}/y\n`)
  }
  put(repo, 'scripts/blob.mjs', '')
  writeFileSync(join(repo, 'scripts/blob.mjs'), Buffer.concat([Buffer.from(`${homeToken()} ${ticketToken()}`), Buffer.from([0, 1, 2])]))
  const r = run(['--repo', repo, '--json'])
  const c = check(r, 'privacy_wall')
  assert.equal(c.ok, true, JSON.stringify(c))
  assert.equal(r.json.checks.length, 5)
})

test('privacy_wall does not follow symlinks outside the repo', () => {
  const repo = fixture()
  const outside = tmp()
  put(outside, 'leak.mjs', homeToken())
  symlinkSync(outside, join(repo, 'scripts'))
  const c = check(run(['--repo', repo, '--json']), 'privacy_wall')
  assert.equal(c.ok, true)
})

const boot = (stub, env = {}) => {
  const repo = fixture({ stub })
  const r = run(['--repo', repo, '--json'], env)
  return { r, c: check(r, 'clean_rubylib_boot'), repo }
}

test('clean_rubylib_boot passes with host Bundler/Ruby env set and ignores it', { skip }, () => {
  const stub = `#!/usr/bin/env ruby
%w[BUNDLE_GEMFILE RUBYOPT GEM_HOME GEM_PATH].each { |k| abort("leaked #{k}") if ENV.key?(k) }
libs = ENV['RUBYLIB'].to_s.split(File::PATH_SEPARATOR)
abort('bad RUBYLIB') unless libs.size == 5 && libs.all? { |l| l.include?('/vendor/') }
puts '{"ok":true,"detected":{"stack":"orca_plugin"}}'
`
  const { r, c, repo } = boot(stub, { BUNDLE_GEMFILE: '/nonexistent/Gemfile', RUBYOPT: '-w', GEM_HOME: '/nonexistent/gh', GEM_PATH: '/nonexistent/gp', RUBYLIB: '/nonexistent/lib' })
  assert.equal(c.ok, true, JSON.stringify(c))
  assert.equal(c.details.stack, 'orca_plugin')
  noLeaks(r, repo)
})

test('clean_rubylib_boot fails when a vendored gem lib dir is missing, even if the host has it', { skip }, () => {
  const repo = fixture()
  rmSync(join(repo, 'vendor/gems/hana'), { recursive: true })
  const r = run(['--repo', repo, '--json'])
  const c = check(r, 'clean_rubylib_boot')
  assert.equal(c.ok, false)
  assert.match(c.summary, /missing/)
  assert.deepEqual(c.details.violations, ['vendor/gems/hana/lib'])
  noLeaks(r, repo)
})

test('clean_rubylib_boot fails when a runtime gem loads from outside vendor/gems', { skip }, () => {
  const hostLib = tmp()
  put(hostLib, 'gems/hana-9.9.9/lib/hana_stub.rb', '')
  const stub = `#!/usr/bin/env ruby\n$LOADED_FEATURES << ${JSON.stringify(join(hostLib, 'gems/hana-9.9.9/lib/hana_stub.rb'))}\nputs '{"ok":true,"detected":{"stack":"orca_plugin"}}'\n`
  const { r, c, repo } = boot(stub)
  assert.equal(c.ok, false)
  assert.match(c.summary, /outside vendor\/gems: hana/)
  noLeaks(r, repo, hostLib)
})

test('clean_rubylib_boot fails for non-zero exit, ok:true with stack ruby, and invalid output', { skip }, () => {
  const exit = boot('#!/usr/bin/env ruby\nwarn "boom"\nexit 3\n')
  assert.equal(exit.c.ok, false)
  assert.match(exit.c.summary, /status 3/)
  assert.equal(exit.r.status, 1)
  noLeaks(exit.r, exit.repo)

  const rubyStack = boot(`#!/usr/bin/env ruby\nputs '{"ok":true,"detected":{"stack":"ruby"}}'\n`)
  assert.equal(rubyStack.c.ok, false)
  assert.match(rubyStack.c.summary, /ruby/)

  const junk = boot('#!/usr/bin/env ruby\nputs "not json"\n')
  assert.equal(junk.c.ok, false)
  assert.match(junk.c.summary, /invalid JSON/)

  const notOk = boot(`#!/usr/bin/env ruby\nputs '{"ok":false,"detected":{"stack":"node"}}'\n`)
  assert.equal(notOk.c.ok, false)
})

test('clean_rubylib_boot accepts a non-ruby stack', { skip }, () => {
  const { c } = boot(`#!/usr/bin/env ruby\nputs '{"ok":true,"detected":{"stack":"node"}}'\n`)
  assert.equal(c.ok, true)
})

test('clean_rubylib_boot fails closed when no Ruby can be found', () => {
  const home = tmp()
  const fixed = ['/opt/homebrew/opt/ruby/bin/ruby', '/opt/homebrew/bin/ruby', '/usr/local/opt/ruby/bin/ruby', '/usr/local/bin/ruby']
  if (fixed.some(existsSync)) return // discovery has fixed absolute locations that cannot be hidden here
  const empty = tmp()
  const repo = fixture()
  const r = run(['--repo', repo, '--json'], { GIRAFFE_TEST_RUBY: undefined, PATH: empty, HOME: home })
  assert.equal(r.status, 1)
  const c = check(r, 'clean_rubylib_boot')
  assert.equal(c.ok, false)
  assert.match(c.summary, /no suitable Ruby/)
  noLeaks(r, repo)
})

test('CLI --repo and human output versus --json', { skip }, () => {
  const repo = fixture()
  const human = run(['--repo', repo])
  assert.equal(human.status, 0, human.out + human.err)
  assert.equal(human.json, null)
  for (const n of NAMES) assert.match(human.out, new RegExp(`PASS ${n}:`))
  assert.match(human.out, /PASS: bundle integrity/)
  noLeaks(human, repo)

  const bad = fixture({ manifest: 'c'.repeat(40) })
  const h = run(['--repo', bad])
  assert.equal(h.status, 1)
  assert.match(h.out, /FAIL revision_match/)
  assert.match(h.out, /FAIL: bundle integrity/)
  noLeaks(h, bad)
})

test('CLI usage errors exit 1 with a usage message', () => {
  for (const args of [['--bogus'], ['--repo']]) {
    const r = run(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.err, /Usage:/)
    assert.equal(r.out, '')
    noLeaks(r)
  }
  assert.match(run(['--repo']).err, /--repo requires a value/)
  assert.match(run(['--bogus']).err, /Unknown argument/)
})

test('selector_shim checks existence, executable bit, clean RUBYLIB --help, and bin/ preference', { skip }, () => {
  const missing = run(['--repo', fixture({ selector: null }), '--json'])
  assert.equal(missing.status, 1)
  assert.equal(check(missing, 'selector_shim').ok, false)
  assert.match(check(missing, 'selector_shim').summary, /missing/)
  noLeaks(missing)

  const nonExec = run(['--repo', fixture({ selectorMode: 0o644 }), '--json'])
  assert.equal(nonExec.status, 1)
  assert.equal(check(nonExec, 'selector_shim').ok, false)
  assert.match(check(nonExec, 'selector_shim').summary, /not executable/)
  noLeaks(nonExec)

  const failing = run(['--repo', fixture({ selector: '#!/usr/bin/env sh\necho "boom" >&2\nexit 2\n' }), '--json'])
  assert.equal(failing.status, 1)
  assert.equal(check(failing, 'selector_shim').ok, false)
  assert.match(check(failing, 'selector_shim').summary, /status 2/)
  noLeaks(failing)

  const preferred = fixture({ selectorPath: 'vendor/giraffe-rb/bin/giraffe-auspecs-selector' })
  const prefRun = run(['--repo', preferred, '--json'])
  assert.equal(prefRun.status, 0, prefRun.out + prefRun.err)
  assert.equal(check(prefRun, 'selector_shim').details.path, 'vendor/giraffe-rb/bin/giraffe-auspecs-selector')
  noLeaks(prefRun, preferred)
})
