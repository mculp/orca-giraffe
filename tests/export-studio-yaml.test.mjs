import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  exportStudioWorkflow, extractCanonicalPolicy, renderWorkflowYaml, upsertWorkflowYaml,
} from '../scripts/export-studio-yaml.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/export-studio-yaml.mjs', import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'studio-yaml-'))

const form = (extra = {}) => ({
  id: 'w1', scope: 'user', parent: 'default', version: 3, layout: { x: 1 }, digest: 'abc',
  name: 'Orca Giraffe', finish: 'DONE',
  settings: { 'DESC-SYNC': { attach_proof: true, evidence_sources: ['verification', 'validation'] } },
  nodes: [
    { id: 'n1', kind: 'tool', name: 'Skydive UI verify', before: 'PUBLISH', after: [], tool: 'Skydive UI verify', inputs: {} },
    { id: 'n2', kind: 'custom', name: 'Check: it', before: 'true', after: ['n1'], retries: 2, note: '- dash' },
  ],
  edges: [{ from: 'n1', to: 'n2' }], removed: ['OLD'], loops: [{ from: 'n2', to: 'n1', max: 3 }], skips: [{ node: 'n2', when: 'x' }],
  ...extra,
})
const lib = (...forms) => Object.fromEntries(forms.map(f => [f.id, f]))
const writeStore = (dir, data, file = 'lib.json') => {
  const p = join(dir, file)
  writeFileSync(p, JSON.stringify(data))
  return p
}

const rubyProbe = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'print 1'], { encoding: 'utf8' })
const RUBY_SKIP = rubyProbe.status === 0 ? false : 'ruby with YAML is not available on PATH'
function rubyYaml(yaml) {
  const out = execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load($stdin.read))'], { input: yaml, encoding: 'utf8' })
  return JSON.parse(out)
}

test('rendered YAML parses with Ruby YAML.safe_load to the extracted policy', { skip: RUBY_SKIP }, () => {
  const policy = extractCanonicalPolicy(form())
  assert.deepEqual(rubyYaml(renderWorkflowYaml(policy)), { workflow: policy })
  const tricky = { name: 'x', finish: 'y', settings: { k: ['yes', '12', 'null', '#c', ''] }, nodes: [] }
  assert.deepEqual(rubyYaml(renderWorkflowYaml(tricky)).workflow, tricky)
})

test('the current .giraffe/config.yml workflow re-renders to equivalent data', { skip: RUBY_SKIP }, () => {
  const cfgPath = fileURLToPath(new URL('../.giraffe/config.yml', import.meta.url))
  if (!existsSync(cfgPath)) return
  const current = rubyYaml(readFileSync(cfgPath, 'utf8')).workflow
  assert.ok(current, 'config has a workflow section')
  const policy = extractCanonicalPolicy(current)
  assert.deepEqual(rubyYaml(renderWorkflowYaml(policy)).workflow, current)
})

test('extractCanonicalPolicy keeps only the eight keys and omits empty optionals', () => {
  const full = extractCanonicalPolicy(form())
  assert.deepEqual(Object.keys(full), ['name', 'finish', 'settings', 'nodes', 'edges', 'removed', 'loops', 'skips'])
  const lean = extractCanonicalPolicy(form({ edges: [], removed: [], loops: [], skips: [] }))
  assert.deepEqual(Object.keys(lean), ['name', 'finish', 'settings', 'nodes'])
  assert.deepEqual(extractCanonicalPolicy({ name: 'a', finish: 'b' }), { name: 'a', finish: 'b', settings: {}, nodes: [] })
})

test('extractCanonicalPolicy rejects malformed templates', () => {
  assert.throws(() => extractCanonicalPolicy(form({ name: undefined })), /"name"/)
  assert.throws(() => extractCanonicalPolicy(form({ finish: '' })), /"finish"/)
  assert.throws(() => extractCanonicalPolicy(form({ name: 'a\nb' })), /control character/)
  assert.throws(() => extractCanonicalPolicy(form({ settings: { X: { y: 'a\u0007' } } })), /control character/)
  assert.throws(() => extractCanonicalPolicy(form({ settings: [] })), /"settings" must be an object/)
  assert.throws(() => extractCanonicalPolicy(form({ nodes: {} })), /"nodes" must be a list/)
  assert.throws(() => extractCanonicalPolicy(form({ edges: 'x' })), /"edges" must be a list/)
  assert.throws(() => extractCanonicalPolicy(null), /must be an object/)
})

test('renderWorkflowYaml is deterministic, aligned, and round-trips through a YAML parser', () => {
  const policy = extractCanonicalPolicy(form())
  const yaml = renderWorkflowYaml(policy)
  assert.equal(yaml, renderWorkflowYaml(JSON.parse(JSON.stringify(policy))))
  assert.match(yaml, /^workflow:\n  name: Orca Giraffe\n  finish: DONE\n  settings:\n    DESC-SYNC:\n      attach_proof: true\n      evidence_sources:\n      - verification\n/)
  assert.match(yaml, /\n  nodes:\n  - id: n1\n    kind: tool\n/)
  assert.match(yaml, /after: \[\]\n/)
  assert.match(yaml, /inputs: \{\}\n/)
  assert.match(yaml, /before: "true"/)
  assert.match(yaml, /name: "Check: it"/)
  assert.match(yaml, /note: "- dash"/)
  assert.ok(yaml.endsWith('\n') && !yaml.endsWith('\n\n'))
  assert.ok(yaml.indexOf('  edges:') < yaml.indexOf('  removed:') && yaml.indexOf('  removed:') < yaml.indexOf('  loops:'))
  for (const leaked of ['scope', 'parent', 'layout', 'digest', 'version', 'w1']) assert.ok(!yaml.includes(leaked), leaked)
})

test('renderWorkflowYaml quotes strings that YAML would coerce', () => {
  const policy = { name: 'x', finish: 'y', settings: { k: ['yes', '12', 'null', '#c', ''] }, nodes: [] }
  const yaml = renderWorkflowYaml(policy)
  assert.match(yaml, /- "yes"\n.*- "12"\n.*- "null"\n.*- "#c"\n.*- ""/s)
})

test('upsertWorkflowYaml appends, replaces in the middle, and is idempotent', () => {
  const yaml = renderWorkflowYaml(extractCanonicalPolicy(form()))
  const base = '# top comment\nversion: 1\n\ntools:\n  a: 1\n'
  const appended = upsertWorkflowYaml(base, yaml)
  assert.equal(appended, `# top comment\nversion: 1\n\ntools:\n  a: 1\n\n${yaml}`)
  assert.equal(upsertWorkflowYaml(appended, yaml), appended)
  assert.equal(upsertWorkflowYaml('', yaml), yaml)

  const middle = `a: 1\nworkflow:\n  name: old\n  nodes: []\n\n# about b\nb: 2\n`
  const replaced = upsertWorkflowYaml(middle, yaml)
  assert.equal(replaced, `a: 1\n${yaml}\n# about b\nb: 2\n`)
  assert.equal(upsertWorkflowYaml(replaced, yaml), replaced)
  const other = renderWorkflowYaml({ name: 'n', finish: 'f', settings: {}, nodes: [] })
  assert.equal(upsertWorkflowYaml(replaced, other), `a: 1\n${other}\n# about b\nb: 2\n`)
})

test('exportStudioWorkflow prints without touching disk and selects automatically', () => {
  const dir = tmp()
  const store = writeStore(dir, lib(form()))
  const config = join(dir, 'config.yml')
  const result = exportStudioWorkflow({ store, config })
  assert.equal(result.written, false)
  assert.match(result.yaml, /^workflow:/)
  assert.equal(existsSync(config), false)
  rmSync(dir, { recursive: true })
})

test('exportStudioWorkflow selects by id or name and refuses ambiguity', () => {
  const dir = tmp()
  const store = writeStore(dir, lib(form(), form({ id: 'w2', name: 'Other' }), form({ id: 'w3', name: 'Other' })))
  assert.match(exportStudioWorkflow({ store, id: 'w1' }).yaml, /name: Orca Giraffe/)
  assert.match(exportStudioWorkflow({ store, name: 'Orca Giraffe' }).yaml, /name: Orca Giraffe/)
  assert.throws(() => exportStudioWorkflow({ store }), /w1 \(Orca Giraffe\), w2 \(Other\).*--id or --name/)
  assert.throws(() => exportStudioWorkflow({ store, name: 'Other' }), /w2, w3.*--id/)
  assert.throws(() => exportStudioWorkflow({ store, id: 'zz' }), /No saved workflow with id "zz"/)
  rmSync(dir, { recursive: true })
})

test('exportStudioWorkflow reads <runs-dir>/.workflows and pools files', () => {
  const dir = tmp()
  mkdirSync(join(dir, '.workflows'))
  writeStore(join(dir, '.workflows'), lib(form()), 'a.json')
  assert.match(exportStudioWorkflow({ runsDir: dir }).yaml, /^workflow:/)
  writeStore(join(dir, '.workflows'), lib(form({ id: 'w9', name: 'Nine' })), 'b.json')
  assert.throws(() => exportStudioWorkflow({ runsDir: dir }), /Several saved workflows/)
  assert.match(exportStudioWorkflow({ runsDir: dir, name: 'Nine' }).yaml, /name: Nine/)
  rmSync(dir, { recursive: true })
})

test('exportStudioWorkflow reports missing and unsafe libraries', () => {
  const dir = tmp()
  assert.throws(() => exportStudioWorkflow({ runsDir: dir }), /No saved workflow exists.*Workflow Studio.*--store/)
  assert.throws(() => exportStudioWorkflow({}), /--store/)
  const bad = join(dir, 'bad.json')
  writeFileSync(bad, '{nope')
  assert.throws(() => exportStudioWorkflow({ store: bad }), /not valid JSON/)
  assert.throws(() => exportStudioWorkflow({ store: writeStore(dir, [1], 'arr.json') }), /object of id/)
  assert.throws(() => exportStudioWorkflow({ store: writeStore(dir, { x: form() }, 'k.json') }), /mismatched id/)
  assert.throws(() => exportStudioWorkflow({ store: dir }), /not a regular file/)
  const real = join(dir, 'real')
  mkdirSync(real)
  const linked = join(dir, 'linked')
  mkdirSync(linked)
  symlinkSync(real, join(linked, '.workflows'))
  assert.throws(() => exportStudioWorkflow({ runsDir: linked }), /symlink/)
  assert.throws(() => exportStudioWorkflow({ store: writeStore(dir, lib(form({ name: '' }))) }), /"name"/)
  rmSync(dir, { recursive: true })
})

test('--write appends, replaces idempotently, preserves other content, creates parents', () => {
  const dir = tmp()
  const store = writeStore(dir, lib(form({ parent: null })))
  const config = join(dir, 'nested', '.giraffe', 'config.yml')
  exportStudioWorkflow({ store, write: true, config })
  assert.equal(readFileSync(config, 'utf8'), renderWorkflowYaml(extractCanonicalPolicy(form())))

  const existing = '# header\nproject: x\n\nworkflow:\n  name: stale\n\n# trailing\nother:\n  - 1\n'
  writeFileSync(config, existing)
  exportStudioWorkflow({ store, write: true, config })
  const first = readFileSync(config, 'utf8')
  assert.ok(first.startsWith('# header\nproject: x\n\nworkflow:\n  name: Orca Giraffe\n'))
  assert.ok(first.endsWith('\n\n# trailing\nother:\n  - 1\n'))
  assert.ok(!first.includes('stale'))
  exportStudioWorkflow({ store, write: true, config })
  assert.equal(readFileSync(config, 'utf8'), first)
  rmSync(dir, { recursive: true })
})

test('CLI prints YAML, writes only with --write, and fails readably without home paths', () => {
  const dir = tmp()
  const store = writeStore(dir, lib(form({ parent: null })))
  const config = join(dir, 'c.yml')
  const printed = spawnSync('node', [SCRIPT, '--store', store, '--config', config], { encoding: 'utf8' })
  assert.equal(printed.status, 0)
  assert.match(printed.stdout, /^workflow:/)
  assert.equal(existsSync(config), false)
  const written = spawnSync('node', [SCRIPT, '--store', store, '--write', '--config', config], { encoding: 'utf8' })
  assert.equal(written.status, 0)
  assert.equal(readFileSync(config, 'utf8'), printed.stdout)
  const empty = spawnSync('node', [SCRIPT, '--runs-dir', dir], { encoding: 'utf8' })
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /^error: No saved workflow exists/)
  assert.ok(!empty.stderr.includes(dir))
  assert.notEqual(spawnSync('node', [SCRIPT, '--bogus'], { encoding: 'utf8' }).status, 0)
  rmSync(dir, { recursive: true })
})

test('script source hardcodes no user paths', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  assert.ok(!/\/Users\/[a-z]/i.test(src.replace('(?:Users|home', '')))
})

test('rendering is byte-for-byte deterministic regardless of input key order', () => {
  const a = renderWorkflowYaml(extractCanonicalPolicy(form()))
  const shuffled = Object.fromEntries(Object.entries(form()).reverse())
  assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(renderWorkflowYaml(extractCanonicalPolicy(shuffled)))), 0)
})

test('duplicate names are refused without a silent choice', () => {
  const dir = tmp()
  const store = writeStore(dir, lib(form({ id: 'a', name: 'Same' }), form({ id: 'b', name: 'Same' })))
  assert.throws(() => exportStudioWorkflow({ store, name: 'Same' }), /Several saved workflows are named "Same": a, b/)
  assert.match(exportStudioWorkflow({ store, id: 'b' }).yaml, /name: Same/)
  rmSync(dir, { recursive: true })
})

test('replacing a workflow section at the end of the file keeps earlier content exact', () => {
  const yaml = renderWorkflowYaml(extractCanonicalPolicy(form()))
  const head = '# c\nkeep: 1\n\n# note\nother:\n  - a\n'
  const out = upsertWorkflowYaml(`${head}workflow:\n  name: old\n  nodes: []\n`, yaml)
  assert.equal(out, `${head}${yaml}`)
  assert.equal(upsertWorkflowYaml(out, yaml), out)
})

test('print mode leaves an existing config byte-identical and errors carry no home paths', () => {
  const dir = tmp()
  const config = join(dir, 'config.yml')
  writeFileSync(config, '# keep\nx: 1\n')
  const before = readFileSync(config)
  exportStudioWorkflow({ store: writeStore(dir, lib(form())), config })
  assert.equal(Buffer.compare(before, readFileSync(config)), 0)
  assert.throws(() => exportStudioWorkflow({ store: join(dir, 'missing.json') }), e => !e.message.includes(dir))
  rmSync(dir, { recursive: true })
})

test('--write refuses parent templates and writes nothing', () => {
  const dir = tmp()
  const config = join(dir, 'c.yml')
  const store = writeStore(dir, lib(form()))
  assert.throws(() => exportStudioWorkflow({ store, write: true, config }), /extends "default".*--local-edits-only/)
  assert.ok(!existsSync(config))
  const r = spawnSync('node', [SCRIPT, '--store', store, '--write', '--config', config], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.ok(!existsSync(config))
  rmSync(dir, { recursive: true })
})

test('--local-edits-only allows writing parent templates with a warning', () => {
  const dir = tmp()
  const config = join(dir, 'c.yml')
  const store = writeStore(dir, lib(form()))
  const res = exportStudioWorkflow({ store, write: true, config, localEditsOnly: true })
  assert.equal(res.written, true)
  assert.match(res.warnings[0], /extends "default"/)
  const text = readFileSync(config, 'utf8')
  exportStudioWorkflow({ store, write: true, config, localEditsOnly: true })
  assert.equal(readFileSync(config, 'utf8'), text)
  assert.match(exportStudioWorkflow({ store }).warnings[0], /extends/)
  rmSync(dir, { recursive: true })
})

test('--write works for project_mode templates, warns, and omits project_mode', () => {
  const dir = tmp()
  for (const mode of ['prototype', 'stack']) {
    const config = join(dir, `${mode}.yml`)
    const store = writeStore(dir, lib(form({ parent: null, project_mode: mode })))
    const res = exportStudioWorkflow({ store, write: true, config })
    assert.equal(res.written, true)
    assert.match(res.warnings[0], /project mode/)
    assert.ok(!readFileSync(config, 'utf8').includes('project_mode'))
  }
  rmSync(dir, { recursive: true })
})

test('warnings printed by the CLI have terminal control characters stripped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'esy-'))
  const store = writeStore(dir, lib(form({ parent: 'x\u001b[2Jevil' })))
  const r = spawnSync('node', [SCRIPT, '--store', store], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.ok(!r.stderr.includes('\u001b'))
  rmSync(dir, { recursive: true, force: true })
})

test('multiline custom-node prompts are preserved as escaped YAML scalars', () => {
  const prompt = 'Check the logs.\nRecord the result.'
  const f = form({ nodes: [{ id: 'c1', kind: 'custom', name: 'Review', before: 'PUBLISH', after: [], prompt }] })
  assert.equal(extractCanonicalPolicy(f).nodes[0].prompt, prompt)
  const yaml = renderWorkflowYaml(extractCanonicalPolicy(f))
  assert.ok(yaml.includes(JSON.stringify(prompt)))
  assert.throws(() => extractCanonicalPolicy(form({ name: 'a\nb' })), /control character/)
})
