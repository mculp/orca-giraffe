// Workflow Studio's repository features against the bundled engine: thin-client repositories, setup beside a configured
// repository, and workflow export. No engine reply is faked.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { base, harness, options, repository, scratch, write, yaml } from './fixtures/worker_harness.mjs'

const tool = argv => ({ argv: [argv], version: '1.0.0', inputs: [], outputs: [], capabilities: { network: false, writes: false },
  limits: { timeout_seconds: 30, max_output_bytes: 4096 } })
const find = (library, id) => library.entries.find(item => item.template.id === id)
const template = (id, fields) => ({ id, name: id, scope: 'personal', parent: 'default', version: 0, finish: 'DONE', nodes: [], settings: {}, ...fields })

async function save(send, form) {
  const { revision } = await send('workflows')
  const saved = await send('save_workflow', { template: form, revision })
  assert.equal(saved.error, undefined, JSON.stringify(saved))
  return saved
}

test('empty settings discover a thin client: extends, repository and pack workflows, and both tool registries', options, async t => {
  const dir = scratch(t)
  write(join(dir, 'packs/shared'), {
    'config.yml': yaml({ ...base, github_repo: 'example/shared', max_build_attempts: 7, instructions: ['instructions/shared.md'],
      workflow_tools: { 'Pack check': tool('tools/pack-check.sh') } }),
    'instructions/shared.md': 'Prefer small changes.\n',
    'tools/pack-check.sh': '#!/bin/sh\necho "{}"\n',
    'workflows/pack-gated.yml': 'name: Pack gated\nfinish: PUBLISH\nnodes:\n- id: w-pack\n  kind: approval\n  name: Release approval\n  prompt: Approve the release?\n  before: PUBLISH\n  after: []\n'
  })
  const app = repository(dir, 'thin-app', {
    '.giraffe/config.yml': yaml({ extends: '../../packs/shared', github_repo: 'example/thin-app', runner: 'scripted', script: 'script.json', workflow_tools: { 'Repo inventory': tool('.giraffe/tools/repo-inventory.sh') } }),
    '.giraffe/script.json': '{}\n', // no model CLI, so doctor needs none installed
    '.giraffe/tools/repo-inventory.sh': '#!/bin/sh\necho "{}"\n',
    '.giraffe/workflows/fast-verify.yml': 'name: Fast verify\nfinish: VERIFY\n'
  })
  const { send, dispose } = harness({ workspaces: [app.workspace] })
  t.after(dispose)

  const seen = await send('observe')
  assert.equal(seen.error, undefined, JSON.stringify(seen))
  assert.equal(seen.active_workspace.id, 'ws-thin-app')
  assert.equal(seen.project.github_repo, 'example/thin-app', 'the repository overrides the pack')
  const ids = seen.project.workflows.map(item => item.id)
  assert.ok(ids.includes('fast-verify') && ids.includes('pack-gated'), ids.join())

  const doctor = await send('doctor')
  assert.equal(doctor.ok, true, JSON.stringify(doctor))
  const check = doctor.checks.find(item => item.id === 'workflows')
  assert.deepEqual([check.status, check.summary], ['pass', 'All 2 workflow file(s) are valid'])

  const library = await send('workflows')
  for (const id of ['fast-verify', 'pack-gated']) assert.equal(find(library, id).read_only, true, id)
  assert.equal(find(library, 'pack-gated').plan.nodes[0].id, 'w-pack')
  assert.deepEqual(find(library, 'default').plan.skips, [{ node: 'INVESTIGATE', reason: 'PLAN researches the repository itself' }])
  assert.deepEqual(library.catalog.tools.map(item => item.label).sort(), ['Pack check', 'Repo inventory'])
  assert.ok(library.catalog.tools.every(item => !('argv' in item)))
  const edit = await send('save_workflow', { template: { ...find(library, 'fast-verify').template, name: 'Mine' }, revision: library.revision })
  assert.deepEqual([edit.code, edit.error], ['workflow', 'Copy a file-backed workflow to edit it.'])
  for (const reply of [seen, doctor, library, edit]) assert.ok(!JSON.stringify(reply).includes(dir), 'no host path leaves the worker')
})

test('a repository without a configuration can be set up while another one is configured', options, async t => {
  const dir = scratch(t)
  const ready = repository(dir, 'ready', { '.giraffe/config.yml': yaml(base) })
  // An Orca plugin whose .gitignore hides the new configuration gives init both things to warn about.
  const bare = repository(dir, 'bare', { '.gitignore': '.giraffe/\n', 'orca-plugin.json': '{"id":"bare"}\n' })
  const { send, dispose, view } = harness({ workspaces: [ready.workspace, bare.workspace] })
  t.after(dispose)

  const first = await send('observe')
  assert.equal(first.active_workspace.id, 'ws-ready')
  assert.deepEqual(first.unconfigured_workspaces.map(item => item.id), ['ws-bare'])

  const chosen = await send('select_workspace', { workspace_id: 'ws-bare' })
  assert.deepEqual([chosen.error, chosen.target], [undefined, { kind: 'setup', key: null }])
  for (let poll = 0; poll < 2; poll++) {
    const setup = await send('observe')
    assert.equal(setup.setup, true)
    assert.equal(setup.unconfigured_workspace.id, 'ws-bare', 'polling keeps the chosen repository, not the focused one')
  }
  assert.equal((await send('workflows')).code, 'configuration', 'setup never falls back to the configured repository')

  const preview = await send('init_preview', { workspace_id: 'ws-bare' })
  assert.equal(preview.warnings?.length, 2, JSON.stringify(preview))
  assert.match(preview.warnings[0], /^\.gitignore ignores \.giraffe\/config\.yml/)
  assert.match(preview.warnings[1], /^Orca plugin detected: keep runs_dir outside the plugin checkout \(e\.g\. \.\.\/\.\.\/\.giraffe-runs\/bare\)/)
  assert.ok(!JSON.stringify(preview).includes(dir))
  const done = await send('init_write', { workspace_id: 'ws-bare' })
  assert.equal(done.written, true, JSON.stringify(done))
  assert.equal(done.active_workspace.id, 'ws-bare')
  assert.deepEqual(done.warnings, preview.warnings)
  assert.equal(done.observe.project.github_repo, 'example/bare')
  assert.equal((await send('observe')).active_workspace.id, 'ws-bare')

  // Once configured, losing the configuration is an error again rather than another setup.
  rmSync(join(bare.root, '.giraffe/config.yml'))
  assert.equal((await send('observe')).code, 'workspace')
  await send('select_workspace', { workspace_id: null })
  view.focus = 'ws-ready'
  assert.equal((await send('observe')).active_workspace.id, 'ws-ready')
})

test('a saved workflow exports to a workflow file that replaces the saved copy', options, async t => {
  const dir = scratch(t)
  const app = repository(dir, 'app', { '.giraffe/config.yml': yaml(base) })
  const { send, dispose } = harness({ workspaces: [app.workspace] })
  t.after(dispose)
  const id = randomUUID()
  await save(send, template(id, { name: 'Release: “careful” look', settings: { INVESTIGATE: { enabled: true }, PLAN: { prompt: 'Line one\nyes: no # not a comment' } },
    nodes: [{ id: 'w-look', kind: 'approval', name: 'Look', prompt: 'Is it right?', before: 'PUBLISH', after: [] }],
    loops: [{ trigger: 'VERIFY', target: 'BUILD', exit: 'checks_pass', retries: 2 }] }))
  const child = randomUUID()
  await save(send, template(child, { name: 'Child', scope: 'personal' }))

  const offer = await send('export_workflow', { id })
  assert.deepEqual(offer.choices.map(item => item.path), ['.giraffe/workflows/release-careful-look.yml', '.giraffe/config.yml'])
  assert.ok(offer.choices.every(item => !('policy' in item)))
  assert.ok(!existsSync(join(app.root, '.giraffe/workflows')), 'a preview writes nothing')
  assert.equal((await send('export_workflow', { id, destination: 'workflow', revision: '0'.repeat(64) })).code, 'workflow_conflict')

  const before = find(await send('workflows'), id)
  const done = await send('export_workflow', { id, destination: 'workflow', revision: offer.revision })
  assert.equal(done.written, true, JSON.stringify(done))
  assert.equal(readFileSync(join(app.root, done.path), 'utf8'), offer.choices[0].yaml, 'what was shown is what was written')
  const after = find(done.library, id)
  assert.equal(after.read_only, true)
  assert.equal(done.library.entries.filter(item => item.template.name === before.template.name).length, 1)
  for (const key of ['settings', 'nodes', 'loops', 'skips', 'steps', 'dependencies', 'finish']) assert.deepEqual(after.plan[key], before.plan[key], key)
  assert.ok(!JSON.stringify([offer, done]).includes(dir))
  assert.equal((await send('export_workflow', { id })).error, 'This workflow already lives in a workflow file.')
  assert.equal((await send('export_workflow', { id: 'default' })).error, 'Copy a built-in workflow to export it.')
})

test('exporting to config.yml keeps the file, everything inherited, and gives the same result again', options, async t => {
  const dir = scratch(t)
  const config = '# Team settings\ngithub_repo: example/app\nbase: main\nstore: local\nworkflow:\n  settings:\n    PLAN:\n      prompt: Follow the style guide.\n  nodes:\n  - id: w-team\n    kind: approval\n    name: Team approval\n    prompt: Approve?\n    before: PUBLISH\n    after: []\n\n# How to check\nchecks: [["true"]]\nspec_command: ["ruby", "{spec}"]\n'
  const app = repository(dir, 'app', { '.giraffe/config.yml': config })
  const path = join(app.root, '.giraffe/config.yml')
  const { send, dispose } = harness({ workspaces: [app.workspace] })
  t.after(dispose)
  const id = randomUUID()
  await save(send, template(id, { name: 'Stricter', settings: { PLAN: { prompt: 'Keep the public API stable.' } },
    nodes: [{ id: 'w-mine', kind: 'approval', name: 'Mine', prompt: 'Is it right?', before: 'PUBLISH', after: [] }] }))

  const once = async () => {
    const { revision, choices } = await send('export_workflow', { id })
    const done = await send('export_workflow', { id, destination: 'config', revision })
    assert.equal(done.written, true, JSON.stringify(done))
    assert.equal(done.path, '.giraffe/config.yml')
    const text = readFileSync(path, 'utf8')
    assert.ok(text.includes(choices[1].yaml))
    return { done, text }
  }
  const { done, text } = await once()
  assert.ok(text.startsWith('# Team settings\ngithub_repo: example/app\n') && text.includes('# How to check\nchecks: [["true"]]'), text)
  const root = find(done.library, 'default').template
  assert.equal(root.name, 'Stricter')
  assert.deepEqual(root.nodes.map(node => node.id), ['w-team', 'w-repo-mine'])
  assert.equal(root.settings.PLAN.prompt, 'Follow the style guide.\nKeep the public API stable.')
  assert.equal(root.skips, undefined, 'the engine’s own default skip is not written down')
  const seen = await send('observe')
  assert.equal(seen.target.key, done.target, 'the reply names the rewritten configuration')
  assert.equal((await once()).text, text, 'a second export changes nothing')
  assert.deepEqual(readdirSync(join(app.root, '.giraffe')).filter(name => name.startsWith('.')), [], 'no trial file is left behind')
})

test('an export that cannot be shared or does not compile is refused and leaves the repository as it was', options, async t => {
  const dir = scratch(t)
  write(join(dir, 'pack'), { 'config.yml': yaml({ ...base, workflow: { settings: { PLAN: { prompt: 'Pack rule.' } } } }) })
  const app = repository(dir, 'app', { '.giraffe/config.yml': yaml(base) })
  const thin = repository(dir, 'thin', { '.giraffe/config.yml': 'extends: ../../pack\ngithub_repo: example/thin\n' })
  const { send, dispose } = harness({ workspaces: [app.workspace, thin.workspace] })
  t.after(dispose)
  const listing = root => readdirSync(join(root, '.giraffe')).filter(name => name !== 'runs').sort()
  const parent = randomUUID()
  const child = randomUUID()
  const local = randomUUID()
  await save(send, template(parent, { name: 'Shared base', scope: 'project' }))
  await save(send, template(child, { name: 'Child', parent }))
  await save(send, template(local, { name: 'Local', settings: { PLAN: { prompt: 'Read /Users/someone/notes.md first.' } } }))

  const orphan = await send('export_workflow', { id: child })
  assert.match(orphan.choices[0].error, /builds on Shared base, which is only saved on this machine/)
  const leaky = await send('export_workflow', { id: local })
  for (const choice of leaky.choices) assert.match(choice.error, /^Remove the local file path from workflow\.settings\.PLAN\.prompt/)
  const refused = await send('export_workflow', { id: local, destination: 'config', revision: leaky.revision })
  assert.equal(refused.code, 'export')

  // Stopping the repository workflow earlier would strand the saved workflows that go further.
  const short = randomUUID()
  await save(send, template(short, { name: 'Short', finish: 'PLAN' }))
  const offer = await send('export_workflow', { id: short })
  const text = readFileSync(join(app.root, '.giraffe/config.yml'), 'utf8')
  const stranded = await send('export_workflow', { id: short, destination: 'config', revision: offer.revision })
  assert.equal(stranded.error, 'Not exported. The parent workflow stops earlier.')
  assert.equal(readFileSync(join(app.root, '.giraffe/config.yml'), 'utf8'), text)
  assert.deepEqual(listing(app.root), ['config.yml'])

  mkdirSync(join(dir, 'elsewhere'))
  symlinkSync(join(dir, 'elsewhere'), join(app.root, '.giraffe/workflows'))
  const linked = await send('export_workflow', { id: short })
  assert.ok(linked.error && !linked.choices, 'a linked workflows folder is never written through')
  assert.deepEqual(readdirSync(join(dir, 'elsewhere')), [])

  await send('select_workspace', { workspace_id: 'ws-thin' })
  const mine = randomUUID()
  await save(send, template(mine, { name: 'Mine', settings: { PLAN: { prompt: 'Mine.' } } }))
  const thinOffer = await send('export_workflow', { id: mine })
  const merged = await send('export_workflow', { id: mine, destination: 'config', revision: thinOffer.revision })
  if (merged.error) assert.equal(readFileSync(join(thin.root, '.giraffe/config.yml'), 'utf8'), 'extends: ../../pack\ngithub_repo: example/thin\n')
  else assert.equal(find(merged.library, 'default').template.settings.PLAN.prompt, 'Pack rule.\nMine.')
  for (const reply of [orphan, leaky, stranded, linked, merged]) assert.ok(!JSON.stringify(reply).includes(dir))
})
