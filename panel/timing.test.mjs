import test from 'node:test'
import assert from 'node:assert/strict'
import { attemptModels, attemptTime, mergeRun } from './model.mjs'
import { inspect } from './view.mjs'
import { samples } from './sample.mjs'

const T0 = Date.parse('2026-11-14T16:00:00.000Z')
const at = seconds => new Date(T0 + seconds * 1000).toISOString()
const running = { status: 'running' }

function withFakeDom(fn) {
  const previous = globalThis.document
  const make = tag => ({
    tag, className: '', dataset: {}, attributes: {}, children: [],
    append(...items) { for (const item of items) if (item != null) this.children.push(typeof item === 'object' ? item : { text: String(item) }) },
    setAttribute(key, value) { this.attributes[key] = String(value) },
    querySelector(selector) { return selector === 'meter' ? walk(this).find(n => n.tag === 'meter') || null : null }
  })
  const walk = (node, acc = []) => {
    if (!node || node.text !== undefined) return acc
    acc.push(node)
    for (const child of node.children) walk(child, acc)
    return acc
  }
  const textOf = node => node.text ?? node.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_ns, tag) => make(tag) }
  try { return fn({ textOf, walk }) } finally { globalThis.document = previous }
}

const render = (run, node, now) => withFakeDom(({ textOf, walk }) => {
  const view = inspect({ run, tab: 'Workflow', node, preview: false, now })
  return { text: textOf(view), nodes: walk(view) }
})

const buildRun = (status, attempts) => ({
  ...samples[0], status,
  nodes: [{ id: 'BUILD', status: 'active', dependencies: [], artifacts: [], attempts }]
})

test('A finished attempt shows a fixed duration from its own start and end', () => {
  const attempt = { started_at: at(0), finished_at: at(125), active: false }
  assert.deepEqual(attemptTime(attempt, running, T0 + 9_999_000), { text: '2m 5s', live: false })
})

test('An executing attempt in a running run counts from its recorded start', () => {
  const attempt = { started_at: at(0), finished_at: null, active: true }
  assert.deepEqual(attemptTime(attempt, running, T0 + 61_000), { text: '1m 1s', live: true, start: T0 })
})

test('Retries keep their own durations', () => {
  const run = buildRun('running', [
    { attempt_id: 'b-1', iteration: 1, state: 'closed', started_at: at(0), finished_at: at(30), active: false },
    { attempt_id: 'b-2', iteration: 2, state: 'closed', started_at: at(40), finished_at: at(160), active: false },
    { attempt_id: 'b-3', iteration: 3, state: 'open', started_at: at(200), finished_at: null, active: true }
  ])
  const { text, nodes } = render(run, 'BUILD', T0 + 215_000)
  assert.match(text, /Attempt 3[^]*Time15s[^]*Attempt 2[^]*Time2m[^]*Attempt 1[^]*Time30s/)
  assert.deepEqual(nodes.filter(n => n.dataset.liveStart).map(n => n.dataset.liveStart), [String(T0 + 200_000), String(T0 + 200_000)])
})

test('A missing timestamp is unknown and never filled from the clock', () => {
  assert.equal(attemptTime({ started_at: null, finished_at: at(30), active: true }, running, T0).text, 'Time unknown · no start recorded')
  assert.equal(attemptTime({ attempt_id: 'old', state: 'closed' }, running, T0).text, 'Time unknown · no start recorded')
  assert.equal(attemptTime({ started_at: at(0), finished_at: null, active: false }, running, T0 + 50_000).text, 'Time unknown · no end recorded')
})

test('A run in changes_requested never ticks, whatever the clock says', () => {
  const run = buildRun('changes_requested', [
    { attempt_id: 'b-1', iteration: 1, state: 'closed', started_at: at(0), finished_at: at(90), active: false },
    { attempt_id: 'b-2', iteration: 2, state: 'open', started_at: at(100), finished_at: null, active: true }
  ])
  const early = render(run, 'BUILD', T0 + 120_000), late = render(run, 'BUILD', T0 + 9_000_000)
  assert.equal(early.text, late.text)
  assert.match(early.text, /Time unknown · no end recorded[^]*1m 30s/)
  assert.equal(early.nodes.some(n => n.dataset.liveStart), false)
})

test('Reopening a run with 100+ events keeps early attempt durations from the attempt record', () => {
  const events = Array.from({ length: 150 }, (_, i) => ({ e: 'node', seq: i + 1, ts: at(i), node: 'BUILD', phase: 'partial' }))
  const attempts = [
    { attempt_id: 'b-1', iteration: 1, state: 'closed', start_seq: 2, done_seq: 5, started_at: at(1), finished_at: at(46), active: false },
    { attempt_id: 'b-2', iteration: 2, state: 'closed', start_seq: 140, done_seq: 149, started_at: at(139), finished_at: at(148), active: false }
  ]
  const previous = { ...buildRun('completed', attempts), run_id: 'r', revision: 1, cursor: 100, events: events.slice(0, 100) }
  const reopened = mergeRun(previous, { ...previous, revision: 2, cursor: 150, after: 100, events: events.slice(100) })
  assert.equal(reopened.events[0].seq, 51, 'the event window no longer holds the first attempt')
  assert.match(render(reopened, 'BUILD', T0 + 9_000_000).text, /Attempt 2[^]*Time9s[^]*Attempt 1[^]*Time45s/)
})

test('Cancelling a run with an open step stops its timer and invents no end time', () => {
  const attempt = { attempt_id: 'b-1', iteration: 1, state: 'open', started_at: at(0), finished_at: null, active: false }
  const { text, nodes } = render(buildRun('cancelled', [attempt]), 'BUILD', T0 + 500_000)
  assert.match(text, /Time unknown · no end recorded/)
  assert.doesNotMatch(text, /8m 20s/)
  assert.equal(nodes.some(n => n.dataset.liveStart), false)
  assert.equal(attemptTime({ ...attempt, active: true }, { status: 'cancelled' }, T0 + 500_000).live, false)
})

test('Each attempt keeps its own model history, and only the executing attempt has models running now', () => {
  const run = buildRun('running', [
    { attempt_id: 'b-1', iteration: 1, state: 'closed', active: false, started_at: at(0), finished_at: at(20),
      active_models: [], model_history: [{ model: 'model-a', state: 'failed' }] },
    { attempt_id: 'b-2', iteration: 2, state: 'open', active: true, started_at: at(30), finished_at: null,
      active_models: ['model-c'], model_history: [{ model: 'model-b', state: 'finished' }, { model: 'model-c', state: 'running' }] }
  ])
  const [first, second] = run.nodes[0].attempts
  assert.deepEqual(attemptModels(first, run), { now: [], history: [{ model: 'model-a', state: 'failed' }] })
  assert.deepEqual(attemptModels(second, run).now, ['model-c'])
  const { text, nodes } = render(run, 'BUILD', T0 + 40_000)
  assert.match(text, /Running nowmodel-cModel callsmodel-bmodel-c[^]*Model callmodel-a · failed/)
  assert.deepEqual(nodes.filter(n => n.className === 'model active').map(n => n.children[0].text), ['model-c'])
})

test('A Build attempt ticks through writer, checks and reviewer while only the executing call is running now', () => {
  const writer = { model: 'writer-model', state: 'finished' }, reviewer = { model: 'reviewer-model', state: 'running' }
  const attempt = phase => ({ attempt_id: 'b-1', iteration: 1, state: 'open', active: true, started_at: at(0), finished_at: null, ...phase })
  const phases = [
    ['writer', attempt({ active_models: ['writer-model'], model_history: [{ ...writer, state: 'running' }] }), 60_000, ['writer-model'], '1m'],
    ['checks', attempt({ active_models: [], model_history: [writer] }), 125_000, [], '2m 5s'],
    ['review', attempt({ active_models: ['reviewer-model'], model_history: [writer, reviewer] }), 200_000, ['reviewer-model'], '3m 20s']
  ]
  for (const [phase, row, elapsedMs, now, time] of phases) {
    const run = buildRun('running', [row])
    assert.deepEqual(attemptModels(row, run).now, now, phase)
    assert.deepEqual(attemptTime(row, run, T0 + elapsedMs), { text: time, live: true, start: T0 }, phase)
    const { nodes } = render(run, 'BUILD', T0 + elapsedMs)
    assert.deepEqual(nodes.filter(n => n.className === 'model active').map(n => n.children[0].text), now, phase)
    assert.ok(nodes.some(n => n.dataset.liveStart === String(T0)), phase + ' keeps ticking')
  }
  assert.deepEqual(attemptModels(phases[2][1], buildRun('running', [])).history.map(row => row.model), ['writer-model', 'reviewer-model'])
})

test('A failed, unpriced attempt followed by a retry never shows its model as running now', () => {
  const failed = { attempt_id: 'b-1', state: 'closed', active: false, started_at: at(0), finished_at: at(5),
    active_models: ['model-a'], model_history: [{ model: 'model-a', state: 'interrupted' }] }
  assert.deepEqual(attemptModels(failed, running).now, [])
  const { text, nodes } = render(buildRun('running', [failed]), 'BUILD', T0 + 60_000)
  assert.match(text, /Model callmodel-a · interrupted/)
  assert.equal(nodes.some(n => n.className === 'model active'), false)
})

test('Old records and deterministic stages get no model label', () => {
  const run = buildRun('running', [
    { attempt_id: 'b-1', iteration: 1, state: 'closed', active: false, started_at: at(0), finished_at: at(5) },
    { attempt_id: 'b-2', iteration: 2, state: 'closed', active: false, started_at: at(6), finished_at: at(9), active_models: [], model_history: [] }
  ])
  assert.deepEqual(attemptModels(run.nodes[0].attempts[0], run), { now: [], history: [] })
  const { text, nodes } = render(run, 'BUILD', T0)
  assert.doesNotMatch(text, /Model call/)
  assert.equal(nodes.some(n => n.className === 'models'), false)
})
