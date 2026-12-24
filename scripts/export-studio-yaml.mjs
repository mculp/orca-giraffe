#!/usr/bin/env node
// Export a saved Workflow Studio template as canonical `workflow:` YAML for
// .giraffe/config.yml. Zero dependencies; prints to stdout unless --write.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ExportError, POLICY_KEYS, extractCanonicalPolicy, fail, isPlain, renderWorkflowYaml, sanitizeText, upsertWorkflowYaml
} from '../panel/workflow-yaml.mjs'

// Workflow Studio renders the same YAML, so the rules live with the panel.
export { ExportError, POLICY_KEYS, extractCanonicalPolicy, renderWorkflowYaml, sanitizeText, upsertWorkflowYaml }

const MAX_STORE_BYTES = 4 * 1024 * 1024
const USAGE = `Usage: export-studio-yaml.mjs [--store <file> | --runs-dir <dir>] [--id <id>] [--name <name>] [--write [--local-edits-only]] [--config <path>]
  --store <file>     Workflow Studio library JSON file
  --runs-dir <dir>   Read <dir>/.workflows/*.json
  --id / --name      Select a saved workflow when several exist
  --write            Update the workflow: section of the config (default .giraffe/config.yml)
  --config <path>    Config file to update with --write
  --local-edits-only Allow --write for a workflow that extends a parent; its inherited checks are NOT included`

function readJsonFile(file) {
  let st
  try { st = lstatSync(file) } catch { fail(`Cannot read ${basename(file)}; check the path`) }
  if (!st.isFile()) fail(`${basename(file)} is not a regular file; pass a plain JSON library file`)
  if (st.size > MAX_STORE_BYTES) fail(`${basename(file)} is larger than 4 MiB; pass a smaller library`)
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { fail(`${basename(file)} is not valid JSON; re-save it from Workflow Studio`) }
  if (!isPlain(parsed)) fail(`${basename(file)} must be a JSON object of id => workflow`)
  const entries = []
  for (const [id, form] of Object.entries(parsed)) {
    if (!isPlain(form)) fail(`${basename(file)} entry "${id}" must be an object`)
    if (form.id !== id) fail(`${basename(file)} entry "${id}" has a mismatched id; keys must equal their id`)
    entries.push({ id, form, source: basename(file) })
  }
  return entries
}

export function loadTemplates({ store, runsDir } = {}) {
  if (store) return readJsonFile(resolve(store))
  if (!runsDir) fail('No library given; pass --store <file> or --runs-dir <dir>')
  const dir = join(resolve(runsDir), '.workflows')
  let st
  try { st = lstatSync(dir) } catch { return [] }
  if (st.isSymbolicLink()) fail('.workflows must not be a symlink; use a real directory')
  if (!st.isDirectory()) fail('.workflows is not a directory')
  return readdirSync(dir).filter(f => f.endsWith('.json')).sort().flatMap(f => readJsonFile(join(dir, f)))
}

const describe = t => `${t.id} (${t.form.name ?? 'unnamed'})`

export function selectTemplate(templates, { id, name } = {}) {
  if (id) {
    const hits = templates.filter(t => t.id === id)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) fail(`Several saved workflows share id "${id}"; remove the duplicate library file`)
    fail(`No saved workflow with id "${id}". Available: ${templates.map(describe).join(', ') || 'none'}`)
  }
  if (name) {
    const hits = templates.filter(t => t.form.name === name)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) fail(`Several saved workflows are named "${name}": ${hits.map(t => t.id).join(', ')}. Pass --id instead`)
    fail(`No saved workflow named "${name}". Available: ${templates.map(describe).join(', ') || 'none'}`)
  }
  if (templates.length === 0) fail('No saved workflow exists. Save one in Workflow Studio or pass --store/--runs-dir')
  if (templates.length > 1) fail(`Several saved workflows exist: ${templates.map(describe).join(', ')}. Pass --id or --name to choose one`)
  return templates[0]
}

export function exportStudioWorkflow(options = {}) {
  const { write = false, config = '.giraffe/config.yml', localEditsOnly = false } = options
  const chosen = selectTemplate(loadTemplates(options), options)
  const yaml = renderWorkflowYaml(extractCanonicalPolicy(chosen.form))
  const warnings = []
  if (chosen.form.project_mode) {
    warnings.push(`Saved workflow "${chosen.id}" uses project mode "${chosen.form.project_mode}", which the exported YAML omits`)
  }
  if (chosen.form.parent) {
    warnings.push(`Saved workflow "${chosen.id}" extends "${chosen.form.parent}", so the YAML holds only its own edits: inherited checks are omitted, and with --write its nodes may duplicate ones already in the repository workflow (Studio then rejects them as duplicate IDs). Review the result before keeping it`)
  }
  if (write && chosen.form.parent && !localEditsOnly) {
    fail(`Saved workflow "${chosen.id}" extends "${chosen.form.parent}", so its export holds only local edits: inherited checks would be dropped from the repository workflow and its nodes could duplicate existing ones. Nothing was written. Print without --write to review, or pass --local-edits-only to write it anyway`)
  }
  if (!write) return { yaml, id: chosen.id, written: false, warnings }
  const target = resolve(config)
  const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const next = upsertWorkflowYaml(existing, yaml)
  mkdirSync(dirname(target), { recursive: true })
  if (next !== existing || !existsSync(target)) writeFileSync(target, next)
  return { yaml, id: chosen.id, written: true, config, warnings }
}

export function parseArgs(argv) {
  const opts = { write: false, config: '.giraffe/config.yml' }
  const valued = { '--store': 'store', '--runs-dir': 'runsDir', '--id': 'id', '--name': 'name', '--config': 'config' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--write') opts.write = true
    else if (arg === '--local-edits-only') opts.localEditsOnly = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (valued[arg]) {
      const v = argv[++i]
      if (v === undefined) fail(`${arg} requires a value`)
      opts[valued[arg]] = v
    } else fail(`Unknown argument ${sanitizeText(arg)}\n${USAGE}`)
  }
  return opts
}

export function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr) {
  try {
    const opts = parseArgs(argv)
    if (opts.help) { out.write(`${USAGE}\n`); return 0 }
    const result = exportStudioWorkflow(opts)
    for (const w of result.warnings) err.write(`warning: ${sanitizeText(w)}\n`)
    if (result.written) err.write(`Wrote workflow "${result.id}" to ${sanitizeText(basename(opts.config))}\n`)
    else out.write(result.yaml)
    return 0
  } catch (e) {
    err.write(`error: ${sanitizeText(e instanceof ExportError ? e.message : `unexpected failure: ${e.message}`)}\n`)
    return 1
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main()
}
