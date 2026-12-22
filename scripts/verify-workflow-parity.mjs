#!/usr/bin/env node
// Verify canonical `workflow:` YAML <-> Workflow Studio parity by compiling both
// through the bundled Giraffe engine and comparing the compiled plans.
// Zero dependencies; read-only. Ruby runs via argv (no shell); data goes over stdin.
//
// Usage: node scripts/verify-workflow-parity.mjs [flags]
//   --config <path>       Giraffe config holding the canonical `workflow:` block
//                         (default .giraffe/config.yml).
//   --studio-file <path>  Workflow Studio JSON: an id-keyed library or one bare
//                         workflow. Compares the Studio plan with its exported YAML.
//   --workflow <value>    Select a workflow from the Studio file by id, then name.
//   --compare-config      With --studio-file, also compare against the config's
//                         compiled workflow.
//   --json                Print a JSON report ({ ok, fields, mismatches, ... }).
// Without --studio-file, the config workflow is compared with a synthesized Studio
// workflow and its exported-YAML round trip. Exit 0 on parity, 1 on any drift or error.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundledPaths, discoverRuby } from '../bridge.mjs'
import {
  POLICY_KEYS, extractCanonicalPolicy, loadTemplates, renderWorkflowYaml, sanitizeText, selectTemplate,
} from './export-studio-yaml.mjs'

export const FIELDS = ['name', 'finish', 'steps', 'dependencies', 'nodes', 'settings', 'edges', 'removed', 'loops', 'skips']
const LIST_FIELDS = ['edges', 'removed', 'loops', 'skips']
const STUDIO_METADATA = ['id', 'parent', 'scope', 'version', 'project_mode', 'created_at', 'updated_at', 'digest', 'base_digest']
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_FILE_BYTES = 4 * 1024 * 1024
const USAGE = `Usage: verify-workflow-parity.mjs [--config <path>] [--studio-file <path>] [--workflow <id-or-name>] [--compare-config] [--json]
  --config <path>      Giraffe config with the canonical workflow: block (default .giraffe/config.yml)
  --studio-file <path> Workflow Studio JSON (library keyed by id, or one bare workflow)
  --workflow <value>   Select a workflow by id, then name
  --compare-config     With --studio-file, also compare against the config workflow
  --json               Print a machine-readable report`

class ParityError extends Error {}
const fail = message => { throw new ParityError(message) }
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// Ruby program is fixed text; all inputs arrive as JSON on stdin.
const RUBY_PROGRAM = String.raw`
require "json"
require "yaml"
require "giraffe/config"
require "giraffe/workflows/compiler"
require "giraffe/workflows/graph"
require "giraffe/workflows/settings"
require "giraffe/workflows/validation"
def fail_with(msg)
  puts JSON.generate({"error" => msg.to_s})
  exit 0
end
def verify_pin!(plan, config:)
  Giraffe::Workflows::Settings.verify!(plan, config: config)
  Giraffe::Workflows::Validation.new(config).plan!(plan)
  Giraffe::Workflows::Graph.new(plan)
  steps = Array(plan["steps"])
  deps = plan["dependencies"].is_a?(Hash) ? plan["dependencies"] : {}
  nodes = Array(plan["nodes"])
  edges = Array(plan["edges"])
  missing_inputs = nodes.count { |n| n["kind"] == "tool" && !n["inputs"].is_a?(Hash) }
  raise "tool node missing inputs map" if missing_inputs > 0
  unscheduled = nodes.map { |n| n["id"] } - steps
  raise "node(s) missing from compiled steps: #{unscheduled.join(", ")}" unless unscheduled.empty?
  dangling_deps = deps.sum { |from, list| (Array(list) - steps).size + (steps.include?(from) ? 0 : 1) }
  raise "dangling dependency reference(s) detected" if dangling_deps > 0
  dangling_edges = edges.count { |e| !steps.include?(e["from"]) || !steps.include?(e["to"]) }
  raise "dangling edge reference(s) detected" if dangling_edges > 0
  digest = plan["digest"]
  raise "pinned plan digest is missing or invalid" unless digest.is_a?(String) && digest.match?(/\A[0-9a-f]{64}\z/)
  {"ok" => true, "digest" => digest, "nodes" => nodes.size, "steps" => steps.size, "dangling_deps" => dangling_deps, "dangling_edges" => dangling_edges, "missing_inputs" => missing_inputs}
end
req = JSON.parse($stdin.read)
path = req.fetch("config")
begin
  text = File.read(path, encoding: Encoding::UTF_8)
  raw = path.end_with?(".yml", ".yaml") ? YAML.safe_load(text, aliases: false) : JSON.parse(text)
rescue Psych::Exception, JSON::ParserError => e
  fail_with("invalid configuration: #{e.message}")
end
raw = {} if raw.nil?
fail_with("invalid configuration: top-level mapping required") unless raw.is_a?(Hash)
raw = raw.transform_keys(&:to_s)
out = {"raw_workflow" => raw["workflow"], "plans" => {}, "pins" => {}, "errors" => {}}
req.fetch("jobs").each do |job|
  label = job.fetch("label")
  begin
    policy =
      if job.key?("yaml")
        parsed = YAML.safe_load(job["yaml"], aliases: false)
        raise "exported YAML must be a mapping with a workflow: block" unless parsed.is_a?(Hash) && parsed["workflow"].is_a?(Hash)
        parsed["workflow"]
      else
        job["policy"]
      end
    overrides = job["use_config"] ? {} : {"workflow" => policy}
    config = Giraffe::Config.load(path, overrides: overrides)
    plan = Giraffe::Workflows::Compiler.new(config: config, templates: {}).compile("default")
    out["pins"][label] = verify_pin!(plan, config: config)
    out["plans"][label] = plan.to_h
  rescue StandardError, ScriptError => e
    out["errors"][label] = e.message.to_s
  end
end
puts JSON.generate(out)
`

function readText(file, what) {
  let st
  try { st = lstatSync(file) } catch { fail(`${what} file not found: ${basename(file)}`) }
  if (!st.isFile()) fail(`${basename(file)} is not a regular file`)
  if (st.size > MAX_FILE_BYTES) fail(`${basename(file)} is larger than 4 MiB`)
  return readFileSync(file, 'utf8')
}

export function parseArgs(argv) {
  const opts = { config: '.giraffe/config.yml', json: false, compareConfig: false }
  const valued = { '--config': 'config', '--studio-file': 'studioFile', '--workflow': 'workflow' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--compare-config') opts.compareConfig = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (valued[arg]) {
      const v = argv[++i]
      if (v === undefined) fail(`${arg} requires a value`)
      opts[valued[arg]] = v
    } else fail(`Unknown argument ${sanitizeText(arg)}\n${USAGE}`)
  }
  return opts
}

function rubyEnv(libDirs) {
  const src = process.env
  const env = { RUBYLIB: libDirs.join(delimiter), PATH: src.PATH || '/usr/bin:/bin' }
  if (src.HOME) env.HOME = src.HOME
  const loc = src.LC_ALL || src.LANG || ''
  env.LANG = /utf-?8$/i.test(loc) ? (src.LANG && /utf-?8$/i.test(src.LANG) ? src.LANG : loc) : 'en_US.UTF-8'
  env.LC_ALL = /utf-?8$/i.test(src.LC_ALL || '') ? src.LC_ALL : (process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8')
  return env
}

async function runRuby(request) {
  const ruby = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
  if (!ruby) fail('Ruby 3.3+ required; install it or set GIRAFFE_TEST_RUBY')
  const { libDirs, available } = bundledPaths(PLUGIN_DIR)
  if (!available) fail('Bundled Giraffe engine is missing under vendor/')
  const r = spawnSync(ruby, ['-W0', '-e', RUBY_PROGRAM], {
    input: JSON.stringify(request), env: rubyEnv(libDirs), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
  })
  if (r.error) fail(`Ruby could not run: ${r.error.code || r.error.message}. Ruby 3.3+ required`)
  if (r.status !== 0) fail(`Ruby failed (exit ${r.status}): ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`)
  try { return JSON.parse(r.stdout) } catch { fail('Ruby returned unreadable output') }
}

function checkKeys(block, allowed, where) {
  if (!isPlain(block)) return
  const bad = Object.keys(block).filter(k => !allowed.includes(k))
  if (bad.length) fail(`Unknown workflow key${bad.length > 1 ? 's' : ''} in ${where}: ${bad.join(', ')}`)
}

function loadStudio(file, selector) {
  const text = readText(resolve(file), 'Studio')
  let parsed
  try { parsed = JSON.parse(text) } catch { fail(`${basename(file)} is not valid JSON`) }
  if (!isPlain(parsed)) fail(`${basename(file)} must be a JSON object`)
  if (typeof parsed.name === 'string' && typeof parsed.finish === 'string') {
    if (selector && selector !== parsed.id && selector !== parsed.name) {
      fail(`${basename(file)} holds one workflow (${parsed.id ?? 'no id'}, "${parsed.name}"); it does not match "${selector}"`)
    }
    return { id: parsed.id ?? parsed.name, form: parsed }
  }
  const templates = loadTemplates({ store: resolve(file) })
  if (selector) {
    if (templates.some(t => t.id === selector)) return selectTemplate(templates, { id: selector })
    return selectTemplate(templates, { name: selector })
  }
  return selectTemplate(templates, {})
}

const isEmptyish = v => v === undefined || v === null || (Array.isArray(v) && v.length === 0)
const isEmptyObj = v => v === undefined || v === null || (isPlain(v) && Object.keys(v).length === 0)

function normalize(field, value) {
  if (LIST_FIELDS.includes(field)) return isEmptyish(value) ? [] : value
  if (field === 'settings') return isEmptyObj(value) ? {} : value
  return value === undefined ? null : value
}

function deepEqual(a, b) {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  if (isPlain(a)) {
    if (!isPlain(b)) return false
    const ka = Object.keys(a), kb = Object.keys(b)
    return ka.length === kb.length && ka.every(k => k in b && deepEqual(a[k], b[k]))
  }
  return false
}

export function comparePlans(expected, actual, against) {
  const mismatches = []
  for (const field of FIELDS) {
    const e = normalize(field, expected?.[field])
    const a = normalize(field, actual?.[field])
    if (!deepEqual(e, a)) mismatches.push({ field, expected: e, actual: a, against })
  }
  return mismatches
}

export async function verify(opts) {
  const configPath = resolve(opts.config)
  readText(configPath, 'Config')
  const studio = opts.studioFile ? loadStudio(opts.studioFile, opts.workflow) : null
  if (!studio && opts.workflow) fail('--workflow requires --studio-file')

  const jobs = []
  let studioForm = null
  // Config's own workflow block is validated first, so key errors beat compile errors.
  const probe = await runRuby({ config: configPath, jobs: [] })
  if (probe.error) fail(probe.error)
  const block = probe.raw_workflow
  if (block !== null && block !== undefined) {
    if (!isPlain(block)) fail('workflow: must be a mapping')
    checkKeys(block, POLICY_KEYS, 'config workflow')
  }
  if (studio) {
    checkKeys(studio.form, [...POLICY_KEYS, ...STUDIO_METADATA], `Studio workflow "${studio.id}"`)
    studioForm = studio.form
  } else {
    if (!isPlain(block)) fail('Config has no workflow: block to verify')
    // Repository blocks may be partial; the engine overlays them on its built-in defaults.
    studioForm = { name: 'Giraffe', finish: 'DONE', ...block }
  }
  const policy = extractCanonicalPolicy(studioForm)
  jobs.push({ label: 'studio', policy }, { label: 'yaml', yaml: renderWorkflowYaml(policy) })
  if (!studio || opts.compareConfig) jobs.push({ label: 'config', use_config: true })

  const res = await runRuby({ config: configPath, jobs })
  if (res.error) fail(res.error)
  for (const [label, msg] of Object.entries(res.errors || {})) fail(`Workflow compile error (${label}): ${msg}`)
  const plans = res.plans
  const pins = res.pins || {}
  const pin = plans.config ? pins.config : pins.studio || null
  const mismatches = []
  if (studio) {
    mismatches.push(...comparePlans(plans.studio, plans.yaml, 'exported YAML'))
    if (opts.compareConfig) mismatches.push(...comparePlans(plans.studio, plans.config, 'config workflow'))
  } else {
    mismatches.push(...comparePlans(plans.config, plans.studio, 'synthesized Studio workflow'))
    mismatches.push(...comparePlans(plans.config, plans.yaml, 'exported YAML round trip'))
  }
  return {
    ok: mismatches.length === 0 && (!pin || pin.ok === true),
    fields: FIELDS,
    mismatches,
    pin,
    mode: studio ? 'studio' : 'config',
    config: basename(configPath),
    ...(studio ? { workflow: studio.id } : {})
  }
}

function scrubber() {
  const roots = [homedir(), PLUGIN_DIR].filter(r => r && r.length > 1)
  return text => {
    let s = String(text ?? '')
    for (const r of roots) s = s.split(r).join('<path>')
    return s.replace(/\/(?:Users|home|private|tmp|var|opt|Volumes)\/[^\s),;"']+/g, '<path>')
  }
}
const cleanDeep = (v, scrub) => {
  if (typeof v === 'string') return scrub(v)
  if (Array.isArray(v)) return v.map(x => cleanDeep(x, scrub))
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), cleanDeep(x, scrub)]))
  return v
}

export async function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr) {
  const scrub = scrubber()
  const safe = t => sanitizeText(scrub(t))
  let json = argv.includes('--json')
  try {
    const opts = parseArgs(argv)
    json = opts.json
    if (opts.help) { out.write(`${USAGE}\n`); return 0 }
    const report = await verify(opts)
    if (json) {
      out.write(`${JSON.stringify(cleanDeep(report, scrub), null, 2)}\n`)
    } else if (report.ok) {
      const pinNote = report.pin?.ok ? `; pinned graph verified (${String(report.pin.digest).slice(0, 8)}, ${report.pin.nodes} nodes, ${report.pin.steps} steps)` : ''
      out.write(`PASS: workflow parity holds across ${FIELDS.length} fields (${FIELDS.join(', ')})${pinNote}\n`)
    } else {
      out.write(`FAIL: ${report.mismatches.length} mismatch(es)\n`)
      for (const m of report.mismatches) out.write(`  - ${safe(m.field)} (vs ${safe(m.against)})\n`)
    }
    return report.ok ? 0 : 1
  } catch (e) {
    const message = safe(e instanceof ParityError ? e.message : e?.name === 'ExportError' ? e.message : `unexpected failure: ${e?.message}`)
    if (json) out.write(`${JSON.stringify({ ok: false, fields: FIELDS, mismatches: [], error: message }, null, 2)}\n`)
    err.write(`error: ${message}\n`)
    return 1
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main()
}
