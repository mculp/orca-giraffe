#!/usr/bin/env node
// Stage a pinned giraffe-rb core checkout and its 4 pure-Ruby runtime gems
// (json_schemer, hana, regexp_parser, simpleidn) into vendor/ so the Orca
// plugin runs zero-config via RUBYLIB alone without Bundler or a C compiler.
//
// Usage:
//   node scripts/bundle-core.mjs --source /path/to/giraffe-rb [--ref <sha|ref>] [--ruby /path/to/ruby] [--out vendor]
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PURE_GEMS = ['json_schemer', 'hana', 'regexp_parser', 'simpleidn']
const CORE_PATHS = ['bin/giraffe', 'lib', 'scripts', 'prompts', 'schemas', 'references']
const OPTIONAL_CORE_PATHS = ['bin/giraffe-auspecs-selector']
const SELECTOR_PATHS = ['bin/giraffe-auspecs-selector', 'scripts/bin/giraffe-auspecs-selector']
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const opts = { source: process.env.GIRAFFE_CORE_DIR || null, ref: null, ruby: null, out: join(REPO_ROOT, 'vendor'), verify: true, updateRevision: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source' && argv[i + 1]) opts.source = resolve(argv[++i])
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i]
    else if (arg === '--ruby' && argv[i + 1]) opts.ruby = resolve(argv[++i])
    else if (arg === '--out' && argv[i + 1]) { opts.out = resolve(argv[++i]); opts.updateRevision = false }
    else if (arg === '--no-verify') opts.verify = false
    else if (arg === '--no-update-revision') opts.updateRevision = false
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write('Usage: node scripts/bundle-core.mjs --source /path/to/giraffe-rb [--ref <sha|ref>] [--ruby /path/to/ruby] [--out <dir>] [--no-verify]\n')
      process.exit(0)
    } else {
      throw new Error('Unknown argument: ' + arg)
    }
  }
  if (!opts.source) throw new Error('Pass --source /path/to/giraffe-rb (or set GIRAFFE_CORE_DIR).')
  if (!opts.ref) {
    const revFile = join(REPO_ROOT, 'core-revision')
    opts.ref = existsSync(revFile) ? readFileSync(revFile, 'utf8').trim() : 'HEAD'
  }
  return opts
}

function candidateRubies(explicit) {
  if (explicit) return [explicit]
  const home = homedir()
  const list = []
  const scan = (base, tail) => {
    if (!existsSync(base)) return
    try {
      for (const entry of readdirSync(base)) {
        const bin = join(base, entry, tail)
        if (existsSync(bin)) list.push(bin)
      }
    } catch { /* ignore unreadable dirs */ }
  }
  scan(join(home, '.local/share/mise/installs/ruby'), 'bin/ruby')
  scan(join(home, '.rbenv/versions'), 'bin/ruby')
  scan(join(home, '.asdf/installs/ruby'), 'bin/ruby')
  scan(join(home, '.rubies'), 'bin/ruby')
  for (const fixed of ['/opt/homebrew/opt/ruby/bin/ruby', '/opt/homebrew/bin/ruby', '/usr/local/opt/ruby/bin/ruby', '/usr/local/bin/ruby']) {
    if (existsSync(fixed)) list.push(fixed)
  }
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const bin = dir && join(dir, 'ruby')
    if (bin && bin !== '/usr/bin/ruby' && existsSync(bin)) list.push(bin)
  }
  return [...new Set(list)]
}

function probeGems(ruby) {
  const script = [
    'require "json"; require "rubygems"',
    `names = ${JSON.stringify(PURE_GEMS)}`,
    'out = {}',
    'names.each do |name|',
    '  spec = Gem::Specification.find_all_by_name(name).sort_by(&:version).last',
    '  abort("missing:" + name) unless spec',
    '  abort("native:" + name) unless spec.extensions.empty?',
    '  out[name] = { version: spec.version.to_s, lib: File.join(spec.full_gem_path, "lib") }',
    'end',
    'print JSON.generate({ ruby_version: RUBY_VERSION, gems: out })'
  ].join('\n')
  const raw = execFileSync(ruby, ['-e', script], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
  return JSON.parse(raw)
}

function resolveGemSource(explicitRuby) {
  for (const ruby of candidateRubies(explicitRuby)) {
    try {
      const info = probeGems(ruby)
      return { ruby, ...info }
    } catch {
      if (explicitRuby) throw new Error(`Ruby ${explicitRuby} is missing one of ${PURE_GEMS.join(', ')} (or has native extensions).`)
    }
  }
  throw new Error(`Could not find a Ruby installation containing pure-Ruby gems: ${PURE_GEMS.join(', ')}. Install json_schemer or pass --ruby.`)
}

function hasGitPath(source, revision, path) {
  try {
    execFileSync('git', ['-C', source, 'cat-file', '-e', `${revision}:${path}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function stageCore(source, ref, targetDir) {
  const revision = execFileSync('git', ['-C', source, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim()
  mkdirSync(targetDir, { recursive: true })
  const paths = [...CORE_PATHS, ...OPTIONAL_CORE_PATHS.filter(p => hasGitPath(source, revision, p))]
  const archive = execFileSync('git', ['-C', source, 'archive', '--format=tar', revision, ...paths], { maxBuffer: 64 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-', '-C', targetDir], { input: archive })
  // Not part of the Ruby core runtime.
  rmSync(join(targetDir, 'scripts/orca_preview.mjs'), { force: true })
  return revision
}

function stageGems(gemsInfo, targetDir) {
  mkdirSync(targetDir, { recursive: true })
  const manifest = {}
  for (const name of PURE_GEMS) {
    const { version, lib } = gemsInfo[name]
    if (!existsSync(lib)) throw new Error(`Gem lib directory missing for ${name}: ${lib}`)
    cpSync(lib, join(targetDir, name, 'lib'), { recursive: true })
    manifest[name] = version
  }
  return manifest
}

function dirBytes(root) {
  let total = 0
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) total += dirBytes(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

function verifyBundle(outDir, ruby) {
  const coreDir = join(outDir, 'giraffe-rb')
  const rubylib = [join(coreDir, 'lib'), ...PURE_GEMS.map(name => join(outDir, 'gems', name, 'lib'))].join(delimiter)
  const cleanEnv = {
    HOME: homedir(),
    TMPDIR: tmpdir(),
    PATH: '/usr/bin:/bin',
    LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
    RUBYLIB: rubylib
  }
  const help = execFileSync(ruby, [join(coreDir, 'bin/giraffe'), '--help'], { env: cleanEnv, encoding: 'utf8', timeout: 10000 })
  if (!help.includes('start')) throw new Error('Bundled bin/giraffe --help did not print expected usage.')
  const selectorPath = SELECTOR_PATHS.map(p => join(coreDir, p)).find(existsSync)
  if (!selectorPath) throw new Error('Bundled giraffe-auspecs-selector launcher is missing.')
  const selectorHelp = execFileSync(selectorPath, ['--help'], {
    env: { ...cleanEnv, GIRAFFE_RUBY: ruby, GIRAFFE_RUBYLIB: rubylib },
    encoding: 'utf8',
    timeout: 10000
  })
  if (!selectorHelp.includes('Usage:')) throw new Error('Bundled giraffe-auspecs-selector --help did not print expected usage.')
  const probeDir = mkdtempSync(join(tmpdir(), 'orca-giraffe-bundle-check-'))
  try {
    const check = execFileSync(ruby, [
      '-rgiraffe',
      '-e',
      'obs = Giraffe::Observer.new(ARGV[0]).read; abort("bad observer") unless obs.fetch("runs").empty?; print "ok"'
    , probeDir], { env: cleanEnv, encoding: 'utf8', timeout: 10000 })
    if (check !== 'ok') throw new Error('Bundled Giraffe::Observer check failed.')
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
}

const opts = parseArgs(process.argv.slice(2))
const gemSource = resolveGemSource(opts.ruby)
const staging = mkdtempSync(join(tmpdir(), 'orca-giraffe-vendor-'))
try {
  const revision = stageCore(opts.source, opts.ref, join(staging, 'giraffe-rb'))
  const gems = stageGems(gemSource.gems, join(staging, 'gems'))
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify({ core_revision: revision, gems }, null, 2) + '\n')
  if (opts.verify) verifyBundle(staging, gemSource.ruby)
  rmSync(opts.out, { recursive: true, force: true })
  cpSync(staging, opts.out, { recursive: true })
  if (opts.updateRevision) writeFileSync(join(REPO_ROOT, 'core-revision'), revision + '\n')
  const mb = (dirBytes(opts.out) / (1024 * 1024)).toFixed(2)
  process.stdout.write(`Bundled giraffe-rb ${revision.slice(0, 12)} + ${PURE_GEMS.length} pure-Ruby gems (${mb} MB) into ${opts.out}\n`)
  for (const [name, version] of Object.entries(gems)) process.stdout.write(`  - ${name} ${version}\n`)
  if (opts.verify) process.stdout.write(`Verified clean-env RUBYLIB boot with Ruby ${gemSource.ruby_version} (${gemSource.ruby})\n`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
