import test from 'node:test'
import assert from 'node:assert/strict'
import { readable } from '../panel/artifact.mjs'

function node(tag) {
  return {
    tag, className: '', children: [], attributes: {}, open: false,
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    replaceChildren(...items) { this.children = []; this.append(...items) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    classList: { add() {} }
  }
}
const walk = (n, acc = []) => { acc.push(n); (n.children || []).forEach(c => walk(c, acc)); return acc }
const textOf = n => n.text ?? (n.children || []).map(textOf).join(' ')

function render(record) {
  const prev = globalThis.document
  globalThis.document = {
    createElement: node, createElementNS: (_, t) => node(t), createTextNode: t => ({ text: String(t) })
  }
  try {
    const root = readable(record)
    return { root, all: walk(root), text: textOf(root) }
  } finally { globalThis.document = prev }
}

test('passing tool check from outputs hides empty errors and shows warnings once', () => {
  const r = render({ family: 'tool_result', content: { tool: 'skydive', outputs: { pass: true, summary: 'ok in ~/x/y', errors: [] }, warnings: ['w1', 'w1', 'w2'] } })
  assert.match(r.text, /Tool check passed/)
  assert.match(r.text, /ok in <local path>/)
  assert.ok(!r.all.some(n => n.tag === 'details'))
  assert.equal(r.all.filter(n => /doctor-check warn/.test(n.className || '')).length, 2)
  assert.match(r.text, /skydive/)
})

test('top-level pass without banner when missing', () => {
  assert.match(render({ family: 'x', content: { pass: true, summary: 's' } }).text, /Tool check passed/)
  assert.ok(!/Tool check/.test(render({ family: 'tool_result', content: { summary: 's' } }).text))
})

test('failing tool check renders literal errors, scrubbed, open', () => {
  const r = render({ family: 'tool_output', content: { pass: false, errors: ['<script>x</script>', '/Users/example/secret', '/Users/example/secret'] } })
  assert.match(r.text, /Tool check failed/)
  const d = r.all.find(n => n.tag === 'details')
  assert.equal(d.open, true)
  assert.match(r.text, /<script>x<\/script>/)
  assert.ok(!r.text.includes('/Users/example'))
  assert.ok(!r.all.some(n => n.tag === 'script' || n.tag === 'img'))
  assert.equal(r.all.filter(n => n.className === 'count').map(textOf)[0], '2')
})

const badges = r => r.all.filter(n => /^badge /.test(n.className || '')).map(n => n.className.slice(6) + ':' + textOf(n))

test('bot_feedback clean: banner, badged rows, other fields, no warning block', () => {
  const r = render({ family: 'bot_feedback', content: {
    overall: 'clean', pr_number: 7, observed_at: '2026-01-01', bot_feedback_warnings: [], timed_out_bot_reviewers: [],
    feedback: [{ feedback_id: 'f1', kind: 'review', resolution_state: 'resolved' }, { feedback_id: 'f2', kind: 'c', resolution_state: 'not_applicable' }],
    ledger: [{ feedback_id: 'f1', decision: 'resolved', candidate_sha: 'abc', processed_at: 't' }, { feedback_id: 'f2', decision: 'not_actionable' }]
  } })
  assert.match(r.text, /Bot review clean/)
  assert.ok(r.all.some(n => n.className === 'reader-outcome current'))
  assert.deepEqual(badges(r), ['current:Resolved', 'muted:Not applicable', 'current:Resolved', 'muted:Not actionable'])
  assert.ok(!r.all.some(n => /notice|doctor-check/.test(n.className || '')))
  assert.match(r.text, /pr_number|Pr Number/i)
  assert.match(r.text, /2026-01-01/)
  assert.match(r.text, /abc/)
  assert.equal(r.all.filter(n => n.tag === 'details').length, 2)
})

test('bot_feedback findings: deduped scrubbed warnings, failed badges, literal HTML', () => {
  const r = render({ family: 'bot_feedback', content: {
    overall: 'findings',
    bot_feedback_warnings: ['w /Users/example/x', { summary: 'w /Users/example/x' }, { message: '<img src=x>' }, { reviewer: 'rv' }, 5, ''],
    timed_out_bot_reviewers: ['bot-a', { name: 'bot-a' }, { reviewer: 'bot-b' }, {}],
    feedback: [{ feedback_id: 'f1', kind: 'k', resolution_state: 'unresolved' }],
    ledger: [{ feedback_id: 'f1', decision: 'finding' }]
  } })
  assert.match(r.text, /Bot review found issues/)
  const lines = r.all.filter(n => n.className === 'doctor-check-body').map(textOf)
  assert.deepEqual(lines, ['w <local path>', '<img src=x>', 'rv', 'Bot reviewer timed out: bot-a', 'Bot reviewer timed out: bot-b'])
  assert.ok(!r.text.includes('/Users/example'))
  assert.ok(!r.all.some(n => n.tag === 'img' || n.tag === 'script'))
  assert.deepEqual(badges(r), ['failed:Unresolved', 'failed:Finding'])
})

test('bot_feedback other overall is muted; absent overall has no banner', () => {
  const r = render({ family: 'bot_feedback', content: { overall: 'pending_review', pr_number: 1 } })
  assert.ok(r.all.some(n => n.className === 'reader-outcome muted'))
  assert.match(r.text, /Pending review/)
  assert.ok(!render({ family: 'bot_feedback', content: { pr_number: 1 } }).all.some(n => /reader-outcome/.test(n.className || '')))
})

test('top-level tool fields: extras visible once, pass/summary not duplicated as rows', () => {
  const r = render({ family: 'tool_result', content: {
    pass: true, summary: 'all good', tool: 'checker', tool_version: '1.2.3',
    evidence_sha256: 'deadbeef01', diagnostics: 'diag-line'
  } })
  assert.match(r.text, /Tool check passed/)
  for (const s of ['all good', 'checker', '1.2.3', 'deadbeef01', 'diag-line']) {
    assert.equal(r.text.split(s).length - 1, 1, s + ' appears once')
  }
})

test('verification and generic records still render', () => {
  const v = render({ family: 'verification', content: { failures: 0, checks: [{ label: 'bin/test', exit_code: 0 }] } })
  assert.match(v.text, /bin\/test/)
  assert.ok(!/Tool check|Bot review/.test(v.text))
  const g = render({ family: 'other', content: { note: 'hello-generic' } })
  assert.match(g.text, /hello-generic/)
  assert.ok(!/Tool check|Bot review/.test(g.text))
})
