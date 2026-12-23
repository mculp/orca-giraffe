import test from 'node:test'
import assert from 'node:assert/strict'
import { launchErrors, projectMode, projectRowBadge, projectSummaryView } from './project-summary.mjs'
import { inspect } from './view.mjs'
import { samples } from './sample.mjs'

function withDom(fn) {
  const prev = globalThis.document
  const make = tag => ({
    tag, className: '', dataset: {}, attributes: {}, children: [],
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => n.tag === sel) || null }
  })
  globalThis.document = { createElement: make, createElementNS: (_ns, tag) => make(tag) }
  try { return fn() } finally { globalThis.document = prev }
}

const walk = (n, out = []) => {
  if (n && n.text === undefined) { out.push(n); n.children.forEach(c => walk(c, out)) }
  return out
}
const textOf = n => n.text ?? n.children.map(textOf).join('')
const view = run => withDom(() => {
  const root = projectSummaryView(run)
  if (!root) return null
  const all = walk(root)
  return {
    text: textOf(root), tags: all.map(n => n.tag),
    actions: all.filter(n => n.dataset.action).map(n => [n.dataset.action, n.dataset.value]),
    rows: all.filter(n => n.className === 'child').map(textOf),
    alerts: all.filter(n => n.attributes.role === 'alert').map(textOf)
  }
})

// Shapes as the bundled engine's observer reports them.
const row = (node, extra = {}) => ({ node, title: node + ' title', child_run_id: null, kind: 'issue',
  run_state: 'not_started', progress: null, outcome: null, waiting_on: null, needs_attention: 0, ...extra })
const failure = (reason, childId) => ({ kind: 'failed', count: 1, reason, run_id: childId, ticket: 'DEMO-1',
  target: { run_ids: ['parent'], node_id: null } })
const stack = (extra = {}) => ({ run_id: 'parent', kind: 'project', status: 'running',
  workflow: { id: 'giraffe-project-stack' }, needs_attention: { count: 0, items: [] },
  children: [row('DEMO-1', { child_run_id: 'run-1', run_state: 'completed' }), row('DEMO-2', { child_run_id: 'run-2', run_state: 'running' }),
    row('DEMO-3', { waiting_on: 'DEMO-2 (requires merged)' })], ...extra })

test('mode comes from the preset, a declared mode, or the single prototype child', () => {
  assert.equal(projectMode(stack()), 'stack')
  assert.equal(projectMode({ kind: 'project', workflow: { id: 'giraffe-project-prototype' } }), 'prototype')
  assert.equal(projectMode({ project_mode: 'stack' }), 'stack')
  assert.equal(projectMode({ kind: 'project', workflow: { id: 'copy' }, children: [row('project')] }), 'prototype')
  assert.equal(projectMode({ kind: 'project', workflow: { id: 'copy' }, children: [row('DEMO-1')] }), null)
  assert.equal(projectMode({ kind: 'milestone', workflow: { id: 'giraffe-project-stack' }, children: [] }), null)
  assert.equal(projectMode(samples[0]), null)
})

test('a stack lists tickets in order with status, run, stacked base and open buttons', () => {
  const { text, rows, actions } = view(stack())
  assert.match(text, /Stack · 3 PRs/)
  assert.deepEqual(rows.map(r => r.slice(0, 6)), ['DEMO-1', 'DEMO-2', 'DEMO-3'])
  assert.doesNotMatch(rows[0], /Stacked on/)
  assert.match(rows[1], /Stacked on DEMO-1.*Run run-2/)
  assert.doesNotMatch(rows[2], /Stacked on/)
  assert.match(rows[2], /Waiting on DEMO-2 \(requires merged\)/)
  assert.deepEqual(actions, [['open-child', 'DEMO-1'], ['open-child', 'DEMO-2']])
})

test('recorded PR base and GitHub PR links are shown, other links are not', () => {
  const { rows } = view(stack({ children: [
    row('DEMO-1', { pr_base: 'main', pr_url: 'https://github.com/example/app/pull/4' }),
    row('DEMO-2', { pr_base: 'giraffe/abc', pr_url: 'javascript:alert(1)' })] }))
  assert.match(rows[0], /→ main.*PR https:\/\/github\.com\/example\/app\/pull\/4/)
  assert.match(rows[1], /→ giraffe\/abc/)
  assert.doesNotMatch(rows[1], /javascript|PR /)
})

test('a prototype is one PR with one row for all tickets', () => {
  const { text, rows } = view({ kind: 'project', status: 'running', workflow: { id: 'giraffe-project-prototype' },
    children: [row('project', { title: 'Checkout' })] })
  assert.match(text, /Prototype · 1 PR/)
  assert.equal(rows.length, 1)
  assert.match(rows[0], /^All tickets · Checkout/)
})

test('launch failures from needs_attention are attached to their ticket, scrubbed and literal', () => {
  const run = stack({ needs_attention: { count: 1, items: [failure('child launch failed: boom in /Users/example/secret <img src=x>', 'run-2')] } })
  const { alerts, rows, tags, text, actions } = view(run)
  assert.deepEqual(alerts, ['Launch failedboom in <local path> <img src=x>'])
  assert.match(rows[1], /Launch failed/)
  assert.match(text, /1 issue has failed/)
  assert.doesNotMatch(text, /secret/)
  assert.ok(!tags.includes('img'))
  assert.ok(!actions.some(([action]) => action === 'jump'), 'the error is not repeated as a jump item')
})

test('child_launch_errors are merged without duplicates, and unmatched ones stay visible', () => {
  const run = stack({ child_launch_errors: { 'DEMO-2': 'boom', gone: 'lost', 'DEMO-3': '' },
    needs_attention: { count: 1, items: [failure('child launch failed: boom', 'run-2')] } })
  assert.deepEqual([...launchErrors(run)], [['DEMO-2', ['boom']], ['', ['lost']]])
  assert.match(view(run).text, /Child launch errorslost/)
})

test('other attention items keep their jump button and parked children read as stopped', () => {
  const approval = { kind: 'approval', count: 1, reason: 'waiting for approval', run_id: 'run-2', target: { run_ids: ['parent', 'run-2'], node_id: 'APPROVAL' } }
  const { actions, rows } = view(stack({ needs_attention: { count: 1, items: [approval] },
    children: [row('DEMO-2', { child_run_id: 'run-2', run_state: 'parked' })] }))
  assert.match(rows[0], /Stopped/)
  assert.deepEqual(actions, [['jump', '0'], ['open-child', 'DEMO-2']])
})

test('inspect shows the summary for a preset project and leaves other runs alone', () => {
  const body = run => withDom(() => textOf(inspect({ run, preview: false, tab: 'Workflow' })))
  assert.match(body({ ...samples[0], ...stack() }), /Stack · 3 PRs/)
  assert.doesNotMatch(body(samples[0]), /Stack ·|Prototype ·/)
  assert.doesNotMatch(body({ ...samples[0], kind: 'project', children: [row('MS-1', { kind: 'milestone' })], needs_attention: { count: 0 } }), /Stack ·|Prototype ·/)
})

test('pending stack tickets follow launch order, blockers first', () => {
  const { rows } = view(stack({ children: [
    row('DEMO-3', { child_run_id: 'run-3', run_state: 'running' }),
    row('DEMO-1', { waiting_on: 'DEMO-2 (requires merged), DEMO-3 (requires merged)' }),
    row('DEMO-2', { waiting_on: 'DEMO-3 (requires merged)' }),
    row('DEMO-4', { waiting_on: 'waiting to start' })] }))
  assert.deepEqual(rows.map(r => r.slice(0, 6)), ['DEMO-3', 'DEMO-2', 'DEMO-1', 'DEMO-4'])
})

test('projectRowBadge formats Stack, Prototype, generic Project, and skips non-projects', () => {
  withDom(() => {
    assert.equal(projectRowBadge({ kind: 'issue' }), null)
    assert.equal(projectRowBadge({}), null)

    const stackBadge = projectRowBadge({ kind: 'project', project_mode: 'stack', child_count: 2, delivered_count: 1, child_launch_error_count: 1 })
    assert.equal(textOf(stackBadge), 'Stack · 1/2')
    assert.match(stackBadge.title, /1 launch error/)

    const protoBadge = projectRowBadge({ kind: 'project', project_mode: 'prototype', child_count: 1, delivered_count: 1 })
    assert.equal(textOf(protoBadge), 'Prototype · 1/1')

    const bareBadge = projectRowBadge({ kind: 'project' })
    assert.equal(textOf(bareBadge), 'Project')

    const catalogStack = projectRowBadge({
      kind: 'project',
      workflow: { project_mode: 'stack' },
      children_total: 4,
      children_delivered: 2,
      child_launch_errors_count: 3
    })
    assert.equal(textOf(catalogStack), 'Stack · 2/4')
    assert.match(catalogStack.title, /3 launch errors/)

    const arrayChildren = projectRowBadge(
      {
        kind: 'project',
        project_mode: 'stack',
        children: [
          { node: 'A-1', child_run_id: 'r-1', run_state: 'running' },
          { node: 'A-2', child_run_id: 'r-2', run_state: 'delivered' },
          { node: 'A-3', child_run_id: null, run_state: 'not_started' }
        ],
        child_launch_errors: ['failed to start A-3']
      },
      [{ run_id: 'r-1', status: 'delivered' }]
    )
    assert.equal(textOf(arrayChildren), 'Stack · 2/3')
    assert.match(arrayChildren.title, /1 launch error/)
    assert.doesNotMatch(arrayChildren.title, /errors/)

    const mapErrors = projectRowBadge({
      kind: 'project',
      project_mode: 'prototype',
      children_total: 1,
      children_delivered: 0,
      child_launch_errors: { project: 'err1', extra: 'err2' }
    })
    assert.equal(textOf(mapErrors), 'Prototype · 0/1')
    assert.match(mapErrors.title, /2 launch errors/)
  })
})
