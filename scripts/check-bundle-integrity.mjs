#!/usr/bin/env node
// Verify bundle integrity: core revision match, no native extensions in vendor/gems,
// a privacy wall over tracked sources, and a clean-RUBYLIB boot of the bundled engine.
// Zero dependencies; read-only. Ruby runs via argv (no shell) with a hand-built env.
//
// Usage: node scripts/check-bundle-integrity.mjs [flags]
//   --repo <dir>  Repository to check (default: current directory).
//   --json        Print a JSON report ({ ok, checks: [{ name, ok, summary, details }] }).
// Exit 0 when every check passes, 1 on any failure or usage error.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join, relative, resolve, sep, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverRuby } from '../bridge.mjs'

const USAGE = `Usage: check-bundle-integrity.mjs [--repo <dir>] [--json]
  --repo <dir>  Repository to check (default: current directory)
  --json        Print a machine-readable report`

const SHA_RE = /^[0-9a-f]{40}$/
const NATIVE_EXTS = new Set(['.so', '.bundle', '.dll', '.dylib', '.c', '.h', '.o'])
const SAFE_USER_NAMES = ['example', 'someone', 'test', 'user', 'dev', 'alice', 'bob', 'runner', 'fixture']
const RUNTIME_GEMS = ['json_schemer', 'hana', 'regexp_parser', 'simpleidn']
// Built from pieces so this file never matches its own patterns.
const HOME_RE = /\/(?:Users|home)\/(\w[\w.-]*)\//g
const TICKET_RE = new RegExp(['\\b', 'AI', 'E-', '\\d+', '\\b'].join(''), 'g')
const SANITIZER_LINE_RE = /(?:Users\|home|\(\?:Users|\\\/Users|\\\/home|home\|Users)/
const SCAN_DIRS = ['scripts', 'tests', 'panel']
const SCAN_FILES = ['.giraffe/config.yml', 'README.md', 'orca-plugin.json', 'core-revision', 'vendor/manifest.json']
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const MAX_FILE_BYTES = 4 * 1024 * 1024

const rel = (repo, p) => relative(repo, p).split(sep).join('/') || '.'
const insideDir = (dir, p) => p === dir || p.startsWith(dir + sep)
const lstatOrNull = p => { try { return lstatSync(p) } catch { return null } }
const realOrNull = p => { try { return realpathSync(p) } catch { return null } }

export function parseArgs(argv) {
  const opts = { repo: process.cwd(), json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--repo') {
      const v = argv[++i]
      if (v === undefined) throw new Error(`--repo requires a value\n${USAGE}`)
      opts.repo = v
    } else throw new Error(`Unknown argument ${JSON.stringify(String(arg).slice(0, 60))}\n${USAGE}`)
  }
  return opts
}

function result(name, violations, okSummary, failSummary, extra = {}) {
  const ok = violations.length === 0
  return { name, ok, summary: ok ? okSummary : failSummary, details: { ...extra, violations } }
}

function checkRevision(repo) {
  const v = []
  const readRel = p => {
    const st = lstatOrNull(join(repo, p))
    if (!st || !st.isFile()) { v.push(`${p}: missing or not a regular file`); return null }
    return readFileSync(join(repo, p), 'utf8')
  }
  const rev = readRel('core-revision')?.trim()
  if (rev !== undefined && rev !== null && !SHA_RE.test(rev)) v.push('core-revision: not a 40-character lowercase hex SHA')
  const manifestText = readRel('vendor/manifest.json')
  if (manifestText !== null) {
    try {
      const manifest = JSON.parse(manifestText)
      if (typeof manifest?.core_revision !== 'string') v.push('vendor/manifest.json: core_revision missing')
      else if (rev && manifest.core_revision !== rev) v.push('vendor/manifest.json: core_revision does not match core-revision')
    } catch { v.push('vendor/manifest.json: invalid JSON') }
  }
  const bin = 'vendor/giraffe-rb/bin/giraffe'
  const st = lstatOrNull(join(repo, bin))
  if (!st || !st.isFile()) v.push(`${bin}: missing or not a regular file`)
  return result('revision_match', v, 'core-revision matches vendor/manifest.json', 'core revision mismatch or missing launcher')
}

function checkNative(repo) {
  const root = join(repo, 'vendor', 'gems')
  const v = []
  const rootStat = lstatOrNull(root)
  if (!rootStat) return result('no_native_extensions', v, 'vendor/gems absent; skipped', '', { skipped: ['vendor/gems'] })
  const realRepo = realOrNull(repo) || repo
  const realRoot = realOrNull(root)
  if (rootStat.isSymbolicLink() || !realRoot || !insideDir(realRepo, realRoot)) {
    v.push('vendor/gems: symlink or escapes repository')
    return result('no_native_extensions', v, '', 'native extension or unsafe link found')
  }
  let scanned = 0
  const walk = dir => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { v.push(`${rel(repo, dir)}: unreadable`); return }
    for (const e of entries) {
      const p = join(dir, e.name)
      const st = lstatOrNull(p)
      if (!st) continue
      if (st.isSymbolicLink()) {
        const target = realOrNull(p)
        if (!target || !insideDir(realRoot, target)) v.push(`${rel(repo, p)}: symlink escapes vendor/gems`)
        continue
      }
      if (st.isDirectory()) { walk(p); continue }
      scanned++
      const name = e.name.toLowerCase()
      if (NATIVE_EXTS.has(extname(name)) || name === 'extconf.rb') v.push(`${rel(repo, p)}: native extension or build artifact`)
    }
  }
  walk(root)
  return result('no_native_extensions', v, `no native extensions in vendor/gems (${scanned} files)`, 'native extension or unsafe link found')
}

function privacyFiles(repo, skipped) {
  const files = []
  const realRepo = realOrNull(repo) || repo
  const addFile = p => {
    const st = lstatOrNull(p)
    if (!st) { skipped.push(rel(repo, p)); return }
    if (st.isSymbolicLink()) {
      const t = realOrNull(p)
      if (!t || !insideDir(realRepo, t)) return
      return
    }
    if (st.isFile() && st.size <= MAX_FILE_BYTES) files.push(p)
  }
  const walk = dir => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p) } else addFile(p)
    }
  }
  for (const d of SCAN_DIRS) {
    const p = join(repo, d)
    const st = lstatOrNull(p)
    if (!st) skipped.push(d)
    else if (st.isDirectory()) walk(p)
  }
  try {
    for (const e of readdirSync(repo, { withFileTypes: true })) if (e.name.endsWith('.mjs')) addFile(join(repo, e.name))
  } catch { /* unreadable repo handled elsewhere */ }
  for (const f of SCAN_FILES) addFile(join(repo, f))
  return [...new Set(files)].filter(p => !rel(repo, p).startsWith('.giraffe/runs/'))
}

function checkPrivacy(repo) {
  const v = []
  const skipped = []
  const files = privacyFiles(repo, skipped)
  for (const p of files) {
    let buf
    try { buf = readFileSync(p) } catch { continue }
    if (buf.includes(0)) continue
    const r = rel(repo, p)
    const inTests = r.startsWith('tests/')
    buf.toString('utf8').split('\n').forEach((line, i) => {
      const at = `${r}:${i + 1}`
      if (!(inTests && SANITIZER_LINE_RE.test(line))) {
        for (const m of line.matchAll(HOME_RE)) {
          const user = m[1]
          if (user && !SAFE_USER_NAMES.includes(user)) { v.push(`${at}: hardcoded local user home path`); break }
        }
      }
      TICKET_RE.lastIndex = 0
      if (TICKET_RE.test(line)) v.push(`${at}: private ticket prefix`)
    })
  }
  return result('privacy_wall', v, `no leaked paths or private ticket prefixes (${files.length} files)`, 'leaked home path or private ticket prefix found', { scanned: files.length, skipped })
}

const PROBE_TAG = '@@host-gem@@ '
const LOAD_PROBE = `at_exit do
  %w[${RUNTIME_GEMS.join(' ')}].each do |g|
    $LOADED_FEATURES.each do |f|
      next unless f.include?("/#{g}") && f =~ %r{/gems/#{g}-[^/]+/lib/}
      $stderr.puts "${PROBE_TAG}#{g}"
    end
  end
end
$0 = ARGV[0]
load ARGV.shift`

function bootEnv(repo) {
  const src = process.env
  const libs = [join(repo, 'vendor/giraffe-rb/lib'), ...RUNTIME_GEMS.map(g => join(repo, 'vendor/gems', g, 'lib'))]
  const env = { PATH: src.PATH || '/usr/bin:/bin', RUBYLIB: libs.join(delimiter) }
  if (src.HOME) env.HOME = src.HOME
  env.LANG = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'
  env.LC_ALL = env.LANG
  return env
}

function scrubWith(repo) {
  return text => {
    let s = String(text ?? '')
    const home = homedir()
    s = s.split(repo).join('.')
    const real = realOrNull(repo)
    if (real) s = s.split(real).join('.')
    if (home && home.length > 1) s = s.split(home).join('~')
    return s.replace(/\/(?:Users|home|private|tmp|var)\/[^\s),;"']+/g, '<path>')
  }
}

async function resolveRuby() {
  let ruby = process.env.GIRAFFE_TEST_RUBY
  if (!ruby) { try { ruby = await discoverRuby() } catch { ruby = null } }
  return ruby || null
}

async function checkBoot(repo) {
  const name = 'clean_rubylib_boot'
  const scrub = scrubWith(repo)
  const failWith = (summary, extra = {}) => ({ name, ok: false, summary, details: extra })
  const ruby = await resolveRuby()
  if (!ruby) return failWith('no suitable Ruby 3.3+ was found')
  const bin = join(repo, 'vendor/giraffe-rb/bin/giraffe')
  const libDirs = [join(repo, 'vendor/giraffe-rb/lib'), ...RUNTIME_GEMS.map(g => join(repo, 'vendor/gems', g, 'lib'))]
  const missing = libDirs.filter(d => !lstatOrNull(d)?.isDirectory()).map(d => rel(repo, d))
  if (missing.length) return failWith('bundled library directories are missing', { violations: missing })
  // Run the launcher through a wrapper that reports any runtime gem loaded from outside the
  // vendored tree, so host-installed gems cannot mask an incomplete bundle.
  const r = spawnSync(ruby, ['-e', LOAD_PROBE, bin, 'init', '--dir', repo, '--json'], {
    env: bootEnv(repo), encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, shell: false,
  })
  const stderrLines = (r.stderr || '').split('\n')
  const hostLoaded = stderrLines.filter(l => l.startsWith(PROBE_TAG)).map(l => l.slice(PROBE_TAG.length))
  r.stderr = stderrLines.filter(l => !l.startsWith(PROBE_TAG)).join('\n')
  if (r.error) return failWith(`bundled giraffe could not run: ${scrub(r.error.code || r.error.message)}`)
  if (r.status !== 0) return failWith(`bundled giraffe exited with status ${r.status}`, { stderr: scrub((r.stderr || '').trim().split('\n').slice(-3).join(' ')) })
  if (hostLoaded.length) {
    const names = [...new Set(hostLoaded)].sort()
    return failWith(`runtime gems loaded from outside vendor/gems: ${names.join(', ')}`, { violations: names })
  }
  let data
  try { data = JSON.parse(r.stdout) } catch { return failWith('bundled giraffe produced invalid JSON') }
  if (data?.ok !== true) return failWith('bundled giraffe reported ok !== true')
  const stack = data?.detected?.stack
  if (typeof stack !== 'string' || stack === '') return failWith('detected.stack is missing or empty')
  if (stack === 'ruby') return failWith('detected.stack is "ruby"; expected a non-Ruby stack')
  return { name, ok: true, summary: `bundled giraffe booted cleanly; detected stack ${scrub(stack)}`, details: { stack: scrub(stack) } }
}

const SELECTOR_SHIM_CANDIDATES = [
  'vendor/giraffe-rb/bin/giraffe-auspecs-selector',
  'vendor/giraffe-rb/scripts/bin/giraffe-auspecs-selector'
]

async function checkSelectorShim(repo) {
  const name = 'selector_shim'
  const scrub = scrubWith(repo)
  const failWith = (summary, violations = [], extra = {}) => ({ name, ok: false, summary, details: { ...extra, violations } })
  const realRepo = realOrNull(repo) || repo
  let chosen = null
  let chosenStat = null
  for (const candidate of SELECTOR_SHIM_CANDIDATES) {
    const abs = join(repo, candidate)
    const st = lstatOrNull(abs)
    if (!st) continue
    if (st.isSymbolicLink() || !st.isFile()) {
      return failWith(`${candidate} is not a regular file`, [`${candidate}: symlink or not a regular file`])
    }
    const realTarget = realOrNull(abs)
    if (!realTarget || !insideDir(realRepo, realTarget)) {
      return failWith(`${candidate} escapes repository`, [`${candidate}: escapes repository`])
    }
    chosen = candidate
    chosenStat = st
    break
  }
  if (!chosen) {
    return failWith('bundled giraffe-auspecs-selector shim is missing', [
      `missing ${SELECTOR_SHIM_CANDIDATES.join(' or ')}`
    ])
  }
  if ((chosenStat.mode & 0o111) === 0) {
    return failWith(`${chosen} is not executable`, [`${chosen}: missing executable permission`])
  }
  const ruby = await resolveRuby()
  if (!ruby) return failWith('no suitable Ruby 3.3+ was found', ['no suitable Ruby 3.3+ was found'])
  const baseEnv = bootEnv(repo)
  const env = { ...baseEnv, GIRAFFE_RUBY: ruby, GIRAFFE_RUBYLIB: baseEnv.RUBYLIB }
  const r = spawnSync(join(repo, chosen), ['--help'], {
    env, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, shell: false
  })
  if (r.error) return failWith(`bundled selector shim could not run: ${scrub(r.error.code || r.error.message)}`, [scrub(r.error.code || r.error.message)])
  if (r.status !== 0) {
    const tail = scrub((r.stderr || '').trim().split('\n').slice(-3).join(' '))
    return failWith(`bundled selector shim exited with status ${r.status}`, [tail || `exit ${r.status}`])
  }
  return { name, ok: true, summary: `${chosen} is executable and exits 0 on --help`, details: { path: chosen, violations: [] } }
}

export async function runChecks(repoDir = process.cwd()) {
  const repo = resolve(repoDir)
  const checks = [checkRevision(repo), checkNative(repo), checkPrivacy(repo), await checkBoot(repo), await checkSelectorShim(repo)]
  return { ok: checks.every(c => c.ok), checks }
}

export async function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr) {
  let opts
  try { opts = parseArgs(argv) } catch (e) {
    err.write(`error: ${e.message}\n`)
    return 1
  }
  if (opts.help) { out.write(`${USAGE}\n`); return 0 }
  const report = await runChecks(opts.repo)
  if (opts.json) out.write(`${JSON.stringify(report, null, 2)}\n`)
  else {
    for (const c of report.checks) {
      out.write(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.summary}\n`)
      if (!c.ok) for (const x of c.details?.violations || []) out.write(`  - ${x}\n`)
    }
    out.write(`${report.ok ? 'PASS' : 'FAIL'}: bundle integrity\n`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main()
}
