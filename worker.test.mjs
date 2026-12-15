import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as worker from './worker.mjs'
import { evidenceState, groups, mergeRun } from './panel/model.mjs'
import { pullRequest } from './panel/pull-request.mjs'
import { entry, layout, sampleLibrary, saveSample } from './panel/studio-model.mjs'
import { samples } from './panel/sample.mjs'
import { controllerEnvironment, controllerOptions } from './bridge.mjs'

const id = 'f79b4e0f-f181-4d78-8a05-a57c819f91a4'

test('a preview resolves newer parents before their children and refuses a broken chain', () => {
  const library = sampleLibrary()
  const child = entry(library, 'example').template
  const check = { kind: 'check', id: 'w-test', name: 'Run tests', before: 'BUILD', after: [], check: 'Test suite' }
  const parent = { ...child, id: 'new-parent', scope: 'repository', name: 'Base checks', version: 0,
    nodes: [check], settings: { BUILD: { prompt: 'Keep the checks' } } }
  const both = saveSample(library, parent)
  const saved = saveSample(both, { ...child, parent: parent.id })
  const plan = entry(saved, child.id).plan
  assert.deepEqual(plan.nodes.map(node => node.id), ['w-test', 'w-ux'])
  assert.equal(plan.settings.BUILD.prompt, 'Keep the checks')
  assert.deepEqual(plan.dependencies.BUILD, [check.id])
  assert.throws(() => saveSample(saved, { ...child, parent: 'missing' }))
  assert.throws(() => saveSample(saved, { ...entry(saved, parent.id).template, parent: child.id }))
})

test('a panel timeout cannot kill a mirror catch-up after a local write', () => {
  const signal = new AbortController().signal
  for (const action of ['sync', 'approve', 'answer', 'cancel']) {
    assert.deepEqual(controllerOptions(action, signal), { timeout: 0 })
  }
  assert.deepEqual(controllerOptions('start', signal), { timeout: 60000 })
  assert.deepEqual(controllerOptions('observe', signal), { timeout: 12000, signal })
  assert.deepEqual(controllerOptions('artifact', signal), { timeout: 12000, signal })
})

test('an artifact read accepts only two IDs', async () => {
  const instance = await mountWorker(worker, { host: mockHost() })
  const request = input => instance.request('runs.artifact', input)
  const valid = { id, artifact_id: randomUUID() }
  for (const bad of [{ id }, { ...valid, id: '../other' }, { ...valid, artifact_id: '--help' },
    { ...valid, artifact_id: [id] }, { ...valid, path: '/tmp/blob' }, { ...valid, action: 'resume' },
    { ...valid, url: 'https://example.com' }, { ...valid, command: 'cat' }]) {
    await assert.rejects(request(bad))
  }
  assert.equal((await request(valid)).code, 'configuration')
  await instance.deactivate()
})

test('the frame can request only an index, an ID, and a safe cursor', () => {
  assert.deepEqual(worker.argumentsFor({}), [])
  assert.deepEqual(worker.argumentsFor({ id, after: 0 }), [id, '--after', '0'])
  for (const bad of [{ id: '../outside' }, { id: '--help' }, { id, after: -2 }, { id, after: '0' },
    { id, after: 1.5 }, { id, path: '/other' }, { id, command: 'resume' }, { after: 1 }]) {
    assert.throws(() => worker.argumentsFor(bad))
  }
})

test('an unconfigured worker offers setup and refuses unreviewed starts', async () => {
  const instance = await mountWorker(worker, { host: mockHost() })
  assert.deepEqual(await instance.request('runs.observe', {}), { setup: true })
  await assert.rejects(instance.request('runs.start', {}))
  assert.equal((await instance.request('runs.review', { issue: 'DEMO-1' })).code, 'configuration')
  assert.deepEqual(instance.refusals, [])
  await instance.deactivate()
})

test('the worker handles bad settings and keeps host paths out of errors', async () => {
  for (const cli of ['./bin/giraffe', '/no/such/private/path']) {
    const host = mockHost({ settings: { giraffePath: cli, runsDir: '/private/runs' } })
    const instance = await mountWorker(worker, { host })
    const { error } = await instance.request('runs.observe', {})
    assert.ok(error)
    assert.ok(!error.includes(cli) && !error.includes('/private/'))
    await instance.deactivate()
  }
})

test('an evidence record for an earlier commit can never appear current', () => {
  const record = { status: 'current', candidate_sha: 'abc' }
  assert.equal(evidenceState(record, 'def'), 'previous')
  assert.equal(evidenceState(record, null), 'previous')
  assert.equal(evidenceState(record, 'abc'), 'current')
  assert.equal(evidenceState({ ...record, status: 'invalidated' }, 'abc'), 'invalidated')
  assert.equal(evidenceState({ ...record, status: 'superseded' }, 'def'), 'superseded')
  assert.equal(evidenceState({ status: 'current' }, 'def'), 'current')
})

test('an answer without new events replaces metadata and preserves history', () => {
  const first = samples[0]
  const second = { ...first, revision: first.revision + 1, questions: [], events: [], after: first.cursor }
  const next = mergeRun(first, second)
  assert.deepEqual(next.questions, [])
  assert.deepEqual(next.events, first.events)
  assert.equal(mergeRun(next, { ...second, revision: 1 }), next)
  assert.equal(mergeRun(next, samples[1]), samples[1])
  const [steps, later] = groups(samples[1])
  assert.equal(steps.at(-1).id, 'PUBLISH')
  assert.equal(later.at(-1).id, 'DONE')
  assert.equal(samples[1].terminal, false)
})

// The repository smoke test supplies a real, disposable directory and Ruby.
// No path is taken from a workspace or a panel.
if (process.env.GIRAFFE_TEST_ROOT) {
  test('read the scripted run through the worker and the real CLI', async () => {
    const settings = { runsDir: process.env.GIRAFFE_TEST_ROOT, giraffePath: process.env.GIRAFFE_TEST_BIN, rubyPath: process.env.GIRAFFE_TEST_RUBY }
    const instance = await mountWorker(worker, { host: mockHost({ settings }) })
    const index = await instance.request('runs.observe', {})
    assert.equal(index.runs.length, 1)
    const id = index.runs[0].run_id
    const { run } = await instance.request('runs.observe', { id })
    assert.equal(run.status, 'waiting_for_answers')
    assert.equal(run.questions[0].text, 'Which greeting?')
    assert.equal(run.nodes.find(n => n.id === 'PUBLISH').status, 'blocked')
    const [brief] = run.nodes.find(n => n.id === 'TRIAGE').artifacts
    assert.ok(!JSON.stringify(run).includes('Greeting for 日本語'))
    const request = { id, artifact_id: brief.artifact_id }
    const record = await instance.request('runs.artifact', request)
    assert.equal(record.content_sha256, brief.content_sha256)
    assert.equal(record.content.summary, 'Greeting for 日本語')
    assert.ok(record.limited && !record.content.ticket.description && !record.content_ref)
    const missing = await instance.request('runs.artifact', { id, artifact_id: randomUUID() })
    assert.equal(missing.code, 'artifact_unavailable')
    assert.ok(missing.error && !JSON.stringify(missing).includes(settings.runsDir))
    const latest = await instance.request('runs.observe', { id, after: run.next_cursor })
    assert.deepEqual(latest.run.events, [])
    assert.equal((await instance.request('runs.cancel', { id, revision: run.revision, request_id: randomUUID() })).code, 'configuration')
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
}

test('the frame cannot supply a command, file, ticket body or invalid revision', async () => {
  const instance = await mountWorker(worker, { host: mockHost() })
  const input = { id, request_id: randomUUID(), revision: 2 }
  for (const issue of ['--config', 'GIR-1 --dry-run', 'https://example.com/GIR-1', 'DEMO-1; ls', {}, null]) {
    await assert.rejects(instance.request('runs.review', { issue }))
  }
  await assert.rejects(instance.request('runs.review', { issue: 'GIR-1', ticket: { title: 'fake' } }))
  await assert.rejects(instance.request('runs.start', { issue: 'GIR-1', fingerprint: 'invalid', request_id: id }))
  await assert.rejects(instance.request('runs.resume', { ...input, command: 'build' }))
  await assert.rejects(instance.request('runs.resume', { ...input, configPath: '/other' }))
  await assert.rejects(instance.request('runs.answer', { ...input, answer: ' ', question_id: 'q' }))
  await assert.rejects(instance.request('runs.cancel', { ...input, revision: 1.5 }))
  await assert.rejects(instance.request('runs.sync', { ...input, id: '../../app' }))
  await assert.rejects(instance.request('runs.publish', input))
  await instance.deactivate()
})

if (process.env.GIRAFFE_TEST_CONFIG) {
  test('review, start, answer, resume and cancel through the worker and detached controller', async () => {
    const settings = { configPath: process.env.GIRAFFE_TEST_CONFIG, giraffePath: process.env.GIRAFFE_TEST_BIN, rubyPath: process.env.GIRAFFE_TEST_RUBY }
    let title = 'Inspect Orca’s workflow — 日本語'
    const refs = []
    const lookup = async ref => {
      refs.push(ref)
      return { id: 'DEMO-9', title, description: 'Private ticket description' }
    }
    const instance = await mountWorker({ default: orca => worker.register(orca, lookup) }, { host: mockHost({ settings }) })
    const send = (action, data) => instance.request('runs.' + action, data)
    const observe = async id => (await send('observe', { id })).run
    const parked = async id => {
      for (let i = 0; i < 30; i++) {
        const row = await observe(id)
        if (row.actions.includes('answer')) return row
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('writer did not park')
    }
    const change = row => ({ id: row.run_id, revision: row.revision, request_id: randomUUID() })
    const issue = 'https://linear.app/team/issue/demo-9/a-title?tracking=skip'
    const plan = await send('review', { issue })
    assert.equal(refs[0], 'https://linear.app/team/issue/DEMO-9')
    assert.equal(plan.project.github_repo, 'example/app')
    assert.equal(plan.ticket.title, title)
    assert.ok(!JSON.stringify(plan).includes('Private ticket'))
    const launch = { issue, request_id: plan.request_id, fingerprint: plan.fingerprint }
    assert.equal((await send('start', { ...launch, request_id: randomUUID() })).code, 'changed')
    const original = title
    title = 'Changed'
    assert.equal((await send('start', launch)).code, 'changed')
    title = original
    const before = await send('observe', {})
    const accepted = await send('start', launch)
    assert.equal(accepted.status, 'accepted')
    assert.ok(!accepted.path)
    assert.deepEqual(await send('start', launch), accepted)
    assert.equal((await send('observe', {})).runs.length, before.runs.length + 1)
    const first = await parked(accepted.run_id)
    assert.equal(first.ticket.title, title)
    const [brief] = first.nodes.find(n => n.id === 'TRIAGE').artifacts
    const record = await send('artifact', { id: first.run_id, artifact_id: brief.artifact_id })
    assert.equal(record.content.ticket.title, title)
    assert.ok(!JSON.stringify(record).includes('Private ticket'))
    assert.equal((await send('artifact', { id: randomUUID(), artifact_id: brief.artifact_id })).code, 'artifact_unavailable')
    assert.equal((await observe(first.run_id)).revision, first.revision)
    const answer = { ...change(first), question_id: first.questions[0].id, answer: 'こんにちは 👋' }
    const replied = await send('answer', answer)
    assert.equal(replied.status, 'accepted')
    assert.deepEqual(await send('answer', answer), replied)
    assert.equal((await send('cancel', change(first))).code, 'stale')
    const paused = await observe(accepted.run_id)
    assert.ok(paused.actions.includes('resume'))
    assert.equal((await send('resume', change(paused))).status, 'accepted')
    const next = await parked(accepted.run_id)
    assert.equal(next.questions[0].text, 'What language?')
    const cancel = change(next)
    assert.equal((await send('cancel', cancel)).status, 'accepted')
    const stopped = await observe(accepted.run_id)
    assert.equal(stopped.status, 'cancelled')
    assert.deepEqual(stopped.actions, [])
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
}

test('workflow authoring never accepts executable content or client paths', async () => {
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  const send = (action, data) => instance.request('runs.' + action, data)
  const template = { id: 'preset', settings: {}, nodes: [] }
  await assert.rejects(send('workflows', { path: '/other' }))
  await assert.rejects(send('validate_workflow', { template: { ...template, nodes: [{ command: ['echo'] }] } }))
  await assert.rejects(send('validate_workflow', { template: { ...template, settings: { TRIAGE: { tools: ['Bash'] } } } }))
  await assert.rejects(send('save_workflow', { template }))
  await assert.rejects(send('review', { workflow_id: '../other', issue: 'GIR-1' }))
  await assert.rejects(send('approve', { id, request_id: randomUUID(), revision: 1, question_id: 'text' }))
  assert.equal((await send('workflows', {})).code, 'configuration')
  await instance.deactivate()
})

if (process.env.GIRAFFE_TEST_CONFIG) {
  test('Studio and the harness agree on an inherited fork, join and earlier stopping point', async () => {
    const settings = { configPath: process.env.GIRAFFE_TEST_CONFIG, giraffePath: process.env.GIRAFFE_TEST_BIN, rubyPath: process.env.GIRAFFE_TEST_RUBY }
    const instance = await mountWorker(worker, { host: mockHost({ settings }) })
    const send = (action, data) => instance.request('runs.' + action, data)
    const { revision } = await send('workflows', {})
    const lint = { id: 'w-lint', name: 'Lint', before: 'VERIFY', kind: 'check', check: 'Check 1', after: [] }
    const parent = { id: 'team', name: 'Team', scope: 'project', version: 0, parent: 'default', finish: 'PUBLISH',
      nodes: [lint], settings: { PLAN: { prompt: 'Check accessibility.' } } }
    const library = await send('save_workflow', { template: parent, revision })
    const review = { id: 'w-review', name: 'Review', before: 'VERIFY', kind: 'review', prompt: 'Check layout.', after: [] }
    const approval = { id: 'w-ok', name: 'Approve', before: 'VERIFY', kind: 'approval', prompt: 'Ready?', after: [lint.id, review.id] }
    const template = { id: 'mine', name: 'My changes', scope: 'personal', version: 0, parent: parent.id, finish: 'VERIFY',
      nodes: [approval, review], settings: { PLAN: { prompt: 'Include phones.' } } }
    const preview = layout(library, template)
    const pinned = await send('validate_workflow', { template })
    assert.deepEqual(pinned.steps.slice(-4), [lint.id, review.id, approval.id, 'VERIFY'])
    assert.deepEqual(pinned.dependencies.VERIFY, [approval.id])
    for (const key of ['steps', 'dependencies', 'settings', 'nodes', 'finish']) assert.deepEqual(preview[key], pinned[key])
    await instance.deactivate()
  })

  test('save, select, pin, inspect and approve a workflow with the real detached writer', async () => {
    const settings = { configPath: process.env.GIRAFFE_TEST_CONFIG, giraffePath: process.env.GIRAFFE_TEST_BIN, rubyPath: process.env.GIRAFFE_TEST_RUBY }
    const lookup = async () => ({ id: 'DEMO-11', title: 'Test workflow', description: 'Private' })
    const instance = await mountWorker({ default: orca => worker.register(orca, lookup) }, { host: mockHost({ settings }) })
    const send = (action, data) => instance.request('runs.' + action, data)
    const index = await send('workflows', {})
    assert.equal(index.entries[0].template.id, 'default')
    const node = { id: 'w-stop', kind: 'approval', name: 'Prêt', prompt: 'Vérifier la portée', after: [], before: 'TRIAGE' }
    const template = { id: 'preset', name: 'Guided', parent: 'default', scope: 'personal', version: 0, finish: 'PLAN', nodes: [node], settings: {} }
    assert.equal((await send('validate_workflow', { template })).steps[0], 'w-stop')
    assert.equal((await send('validate_workflow', { template: { ...template, nodes: [{ ...node, after: ['w-stop'] }] } })).code, 'workflow')
    const saved = await send('save_workflow', { template, revision: index.revision })
    assert.equal(saved.entries.at(-1).template.version, 1)
    assert.equal((await send('save_workflow', { template, revision: index.revision })).code, 'workflow_conflict')
    const selection = { issue: 'DEMO-11', workflow_id: 'preset' }
    const confirm = review => send('start', { ...selection, request_id: review.request_id, fingerprint: review.fingerprint })
    const first = await send('review', selection)
    assert.equal(first.workflow.name, 'Guided')
    const updated = { ...template, name: 'Révision de l’équipe', version: 1 }
    const second = await send('save_workflow', { template: updated, revision: saved.revision })
    assert.equal((await confirm(first)).code, 'changed')
    const plan = await send('review', selection)
    const { run_id } = await confirm(plan)
    await send('save_workflow', { template: { ...updated, version: 2, nodes: [] }, revision: second.revision })
    const read = async () => (await send('observe', { id: run_id })).run
    let run = await read()
    for (let i = 0; i < 20 && !run.actions.includes('approve'); i++) run = await read()
    assert.equal(run.workflow.digest, plan.workflow.digest)
    assert.equal(run.workflow.name, updated.name)
    assert.equal(run.questions[0].text, node.prompt)
    assert.equal(run.workflow.version, 2)
    assert.equal(run.nodes[0].status, 'waiting_for_answers')
    assert.equal(run.nodes[1].status, 'blocked')
    assert.ok(!run.steps.includes('PUBLISH'))
    const change = () => ({ id: run_id, revision: run.revision, request_id: randomUUID() })
    const question_id = run.questions[0].id
    assert.equal((await send('resume', change())).code, 'unavailable')
    assert.equal((await send('answer', { ...change(), question_id, answer: 'yes' })).code, 'unavailable')
    const request = { ...change(), question_id }
    const accepted = await send('approve', request)
    assert.equal(accepted.status, 'accepted')
    assert.deepEqual(await send('approve', request), accepted)
    run = await read()
    assert.equal(run.nodes[0].status, 'completed')
    assert.equal(run.status, 'paused')
    assert.ok(run.actions.includes('resume'))
    assert.equal((await send('cancel', change())).status, 'accepted')
    await instance.deactivate()
  })
}

test('pullRequest parses GitHub PR references and rejects Linear and unsafe inputs', () => {
  assert.deepEqual(pullRequest('#42'), { number: 42 })
  assert.deepEqual(pullRequest('42'), { number: 42 })
  assert.deepEqual(pullRequest('  #42\n'), { number: 42 })
  assert.deepEqual(pullRequest('\t42 '), { number: 42 })
  assert.deepEqual(pullRequest(String(Number.MAX_SAFE_INTEGER)), { number: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(pullRequest('owner/repo#42'), { number: 42, repository: 'owner/repo' })
  assert.deepEqual(pullRequest('  My-Org/my.repo_1#7  '), { number: 7, repository: 'My-Org/my.repo_1' })
  for (const url of [
    'https://github.com/owner/repo/pull/42',
    'https://github.com/owner/repo/pull/42/',
    'https://github.com/owner/repo/pull/42/files',
    'https://github.com/owner/repo/pull/42/files?w=1#diff-abc',
    'https://github.com/owner/repo/pull/42/commits',
    'https://github.com/owner/repo/pull/42/checks?check_run_id=9',
    'https://github.com/owner/repo/pull/42/changes',
    'https://github.com/owner/repo/pull/42#issuecomment-99',
    '  https://github.com/owner/repo/pull/42/?a=1#top  '
  ]) {
    assert.deepEqual(pullRequest(url), { number: 42, repository: 'owner/repo' })
  }
  for (const bad of [
    'PR-42', 'pr-42', 'GIR-42', 'https://linear.app/team/issue/PR-42',
    '', '   ', null, undefined, 42, {}, '0', '#0', '042', '#042', '-42', '+42', '42.5',
    '9007199254740992', 'owner/repo#0', 'owner/repo#042', 'owner/.#42', 'owner/..#42',
    'https://github.com/owner/repo/issues/42', 'https://github.com/owner/repo/pulls',
    'https://github.com/owner/repo/pull/0', 'https://github.com/owner/repo/pull/042',
    'https://github.com/owner/repo/pull/42/merge', 'https://github.com/owner/repo/pull/42/files/extra',
    'https://github.com/owner/repo/pull/42; ls', 'https://github.com/owner/repo/pull/42 --dry-run',
    'http://github.com/owner/repo/pull/42', 'https://user:pass@github.com/owner/repo/pull/42',
    'https://github.com:443/owner/repo/pull/42', 'https://evil.github.com/owner/repo/pull/42',
    'https://github.com.evil.com/owner/repo/pull/42', '#42 --dry-run', 'a'.repeat(1025)
  ]) {
    assert.equal(pullRequest(bad), null)
  }
})

test('gh credentials and extended review timeout apply only to pull request reviews', () => {
  const signal = new AbortController().signal
  const prQuery = { action: 'review', pull_request: { number: 42 } }
  const ticketQuery = { action: 'review', ticket: { id: 'GIR-1' } }
  assert.deepEqual(controllerOptions('review', signal), { timeout: 12000, signal })
  assert.deepEqual(controllerOptions('review', signal, ticketQuery), { timeout: 12000, signal })
  assert.deepEqual(controllerOptions('review', signal, prQuery), { timeout: 30000, signal })
  assert.deepEqual(controllerOptions('start', signal, { action: 'start', pull_request: { number: 42 } }), { timeout: 60000 })

  const source = {
    HOME: '/tmp/home', PATH: '/usr/bin:/bin', GH_TOKEN: 'gh-tok', GITHUB_TOKEN: 'github-tok',
    GH_CONFIG_DIR: '/tmp/gh', SSH_AUTH_SOCK: '/tmp/ssh', CLAUDE_CODE_OAUTH_TOKEN: 'claude-tok',
    ANTHROPIC_API_KEY: 'anthropic-key', TEMPER_TOKEN: 'temper-tok',
    ORCA_USER_DATA_PATH: '/tmp/orca', LINEAR_API_KEY: 'linear-key'
  }
  const prEnv = controllerEnvironment(null, prQuery, source)
  assert.equal(prEnv.GH_TOKEN, 'gh-tok')
  assert.equal(prEnv.GITHUB_TOKEN, 'github-tok')
  assert.equal(prEnv.GH_CONFIG_DIR, '/tmp/gh')
  for (const denied of ['SSH_AUTH_SOCK', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'TEMPER_TOKEN', 'ORCA_USER_DATA_PATH', 'LINEAR_API_KEY']) {
    assert.equal(prEnv[denied], undefined)
  }
  const linearEnv = controllerEnvironment(null, ticketQuery, source)
  for (const denied of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'SSH_AUTH_SOCK', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'TEMPER_TOKEN', 'ORCA_USER_DATA_PATH', 'LINEAR_API_KEY']) {
    assert.equal(linearEnv[denied], undefined)
  }
  const startEnv = controllerEnvironment(null, { action: 'start', pull_request: { number: 42 } }, source)
  assert.equal(startEnv.GH_TOKEN, 'gh-tok')
  assert.equal(startEnv.ANTHROPIC_API_KEY, 'anthropic-key')
  assert.equal(startEnv.LINEAR_API_KEY, undefined)
})

test('adopt-pr forwarding bypasses Linear, checks workflow match, validates PR responses, and hides gh diagnostics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-pr-worker-'))
  const planPath = join(dir, 'reply.json')
  const logPath = join(dir, 'requests.jsonl')
  const scriptPath = join(dir, 'stub.mjs')
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, '{}')
  writeFileSync(scriptPath, `
import { appendFileSync, readFileSync } from 'node:fs'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(body) + '\\n')
const reply = JSON.parse(readFileSync(${JSON.stringify(planPath)}, 'utf8'))
if (reply.stderr !== undefined) process.stderr.write(typeof reply.stderr === 'string' ? reply.stderr : JSON.stringify(reply.stderr))
if (reply.stdout !== undefined) process.stdout.write(typeof reply.stdout === 'string' ? reply.stdout : JSON.stringify(reply.stdout))
process.exit(reply.exit ?? 0)
`)

  const setReply = reply => writeFileSync(planPath, JSON.stringify(reply))
  const calls = () => {
    try { return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    catch { return [] }
  }

  const lookups = []
  const lookup = async ref => {
    lookups.push(ref)
    return { id: ref, title: 'Linear ticket ' + ref, description: 'Private' }
  }
  const settings = { giraffePath: scriptPath, rubyPath: process.execPath, configPath }
  const instance = await mountWorker({ default: orca => worker.register(orca, lookup) }, { host: mockHost({ settings }) })
  const send = (action, data) => instance.request('runs.' + action, data)
  const baseSha = 'a'.repeat(40)
  const headSha = 'b'.repeat(40)
  const fingerprint = 'c'.repeat(64)
  const requestId = randomUUID()
  const project = { github_repo: 'owner/repo', base: 'origin/main', pr_base: 'main', runner: 'claude', model: 'sonnet', run_budget_usd: 25, store: 'local', checks: 1 }
  const validReview = {
    project,
    ticket: { id: 'PR-42', title: 'Tighten parser', body: 'secret pr body' },
    workflow: { id: 'adopt-pr', name: 'Adopt PR', finish: 'PLAN', version: 1 },
    base_sha: headSha,
    pull_request: { number: 42, repository: 'owner/repo', base_sha: baseSha, head_sha: headSha, base_ref: 'main', head_ref: 'fix-parser', body: 'secret body', diff: 'secret diff' },
    fingerprint,
    request_id: requestId
  }

  try {
    // Panel-supplied PR metadata and malformed PR inputs are rejected.
    await assert.rejects(send('review', { issue: '#42', workflow_id: 'adopt-pr', pull_request: { number: 42, body: 'fake' } }))
    await assert.rejects(send('review', { issue: '#42', workflow_id: 'adopt-pr', body: 'fake' }))
    await assert.rejects(send('review', { issue: '#42', workflow_id: 'adopt-pr', ticket: { id: 'PR-42', title: 'fake' } }))
    await assert.rejects(send('start', { issue: '#42', workflow_id: 'adopt-pr', request_id: requestId, fingerprint, pull_request: { number: 42 } }))
    await assert.rejects(send('review', { issue: '#0', workflow_id: 'adopt-pr' }))
    await assert.rejects(send('review', { issue: 'https://github.com/owner/repo/issues/42', workflow_id: 'adopt-pr' }))

    // Workflow mismatches fail before Linear lookup or spawning the controller.
    assert.equal((await send('review', { issue: '#42' })).code, 'workflow')
    assert.equal((await send('review', { issue: '#42', workflow_id: 'default' })).code, 'workflow')
    assert.equal((await send('review', { issue: 'PR-42', workflow_id: 'adopt-pr' })).code, 'workflow')
    assert.equal((await send('review', { issue: 'GIR-12', workflow_id: 'adopt-pr' })).code, 'workflow')
    assert.equal((await send('start', { issue: '#42', workflow_id: 'default', request_id: requestId, fingerprint })).code, 'workflow')
    assert.equal(lookups.length, 0)
    assert.equal(calls().length, 0)

    // PR-42 remains a Linear identifier for non-adopt-pr workflows.
    setReply({ stdout: { project, ticket: { id: 'PR-42', title: 'Linear ticket PR-42' }, base_sha: baseSha, fingerprint, request_id: requestId } })
    const linearPlan = await send('review', { issue: 'PR-42' })
    assert.equal(linearPlan.ticket.id, 'PR-42')
    assert.deepEqual(lookups, ['PR-42'])
    assert.equal(calls().at(-1).ticket.id, 'PR-42')
    assert.equal(calls().at(-1).pull_request, undefined)

    // PR review bypasses Linear, forwards only parsed PR metadata, and strips body/diff.
    setReply({ stdout: validReview })
    const prPlan = await send('review', { issue: '  Owner/Repo#42  ', workflow_id: 'adopt-pr' })
    assert.deepEqual(lookups, ['PR-42'])
    assert.deepEqual(calls().at(-1), { action: 'review', workflow_id: 'adopt-pr', pull_request: { number: 42, repository: 'Owner/Repo' } })
    assert.equal(prPlan.ticket.id, 'PR-42')
    assert.equal(prPlan.base_sha, headSha)
    assert.deepEqual(prPlan.pull_request, { number: 42, repository: 'owner/repo', base_sha: baseSha, head_sha: headSha, base_ref: 'main', head_ref: 'fix-parser' })
    assert.ok(!JSON.stringify(prPlan).includes('secret'))

    // PR start bypasses Linear and forwards parsed PR reference without issue or ticket.
    const runId = randomUUID()
    setReply({ stdout: { status: 'accepted', run_id: runId, request_id: requestId } })
    const started = await send('start', {
      issue: 'https://github.com/owner/repo/pull/42/files?w=1',
      workflow_id: 'adopt-pr', request_id: requestId, fingerprint
    })
    assert.deepEqual(started, { status: 'accepted', run_id: runId, request_id: requestId })
    assert.deepEqual(lookups, ['PR-42'])
    assert.deepEqual(calls().at(-1), {
      action: 'start', workflow_id: 'adopt-pr', request_id: requestId, fingerprint,
      pull_request: { number: 42, repository: 'owner/repo' }
    })

    // Tampered or mismatched PR review responses fail validation.
    for (const bad of [
      { ...validReview, ticket: { id: 'PR-99', title: 'Wrong' } },
      { ...validReview, pull_request: { ...validReview.pull_request, number: 99 } },
      { ...validReview, pull_request: { ...validReview.pull_request, repository: 'other/repo' } },
      { ...validReview, base_sha: baseSha },
      { ...validReview, pull_request: { ...validReview.pull_request, head_sha: 'not-a-sha' }, base_sha: 'not-a-sha' },
      { ...validReview, workflow: { id: 'default', name: 'Giraffe', finish: 'PUBLISH', version: 1 } }
    ]) {
      setReply({ stdout: bad })
      assert.equal((await send('review', { issue: 'owner/repo#42', workflow_id: 'adopt-pr' })).code, 'version')
    }

    // Refusals never leak GitHub CLI diagnostics or secrets.
    setReply({ exit: 1, stderr: { code: 'pull_request', error: 'gh: HTTP 404 https://api.github.com/secret ghp_secret' } })
    const prFailure = await send('review', { issue: '#42', workflow_id: 'adopt-pr' })
    assert.equal(prFailure.code, 'pull_request')
    assert.ok(!prFailure.error.includes('404') && !prFailure.error.includes('ghp_secret') && !prFailure.error.includes('api.github.com'))

    setReply({ exit: 1, stderr: 'gh: authentication failed for ghp_secret' })
    const rawFailure = await send('review', { issue: '#42', workflow_id: 'adopt-pr' })
    assert.equal(rawFailure.code, 'configuration')
    assert.ok(!rawFailure.error.includes('ghp_secret') && !rawFailure.error.includes('authentication failed'))

    setReply({ exit: 1, stderr: { code: 'changed' } })
    assert.equal((await send('start', { issue: '#42', workflow_id: 'adopt-pr', request_id: requestId, fingerprint })).code, 'changed')

    setReply({ exit: 1, stderr: { code: 'workflow', error: 'Adopt PR requires a pull request.' } })
    assert.deepEqual(await send('review', { issue: '#42', workflow_id: 'adopt-pr' }), {
      code: 'workflow', error: 'Adopt PR requires a pull request.'
    })
  } finally {
    await instance.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
})
