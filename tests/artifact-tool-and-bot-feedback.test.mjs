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
