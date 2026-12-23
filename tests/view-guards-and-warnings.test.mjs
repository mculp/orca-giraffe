import test from 'node:test'
import assert from 'node:assert/strict'
import { browser, inspect } from '../panel/view.mjs'
import { samples } from '../panel/sample.mjs'

function render(run) {
  const prev = globalThis.document
  const make = tag => ({
    tag: String(tag).toLowerCase(), className: '', dataset: {}, style: {}, attributes: {}, children: [],
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => sel === 'meter' && n.tag === 'meter') || null }
  })
  const walk = (n, acc = []) => { if (n && n.text === undefined) { acc.push(n); (n.children || []).forEach(c => walk(c, acc)) } return acc }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  try {
    const root = inspect({ run, preview: false, tab: 'Workflow' })
    return { text: textOf(root), codes: walk(root).filter(n => n.tag === 'code').map(textOf) }
  } finally { globalThis.document = prev }
}

const base = { ...samples[0], status: 'paused', actions: ['resume', 'cancel'] }
const paused = (cap, counts, extra = {}) => render({ ...base, ...extra,
  error: `run stopped at INVESTIGATE: reached ${cap} limit (${counts}); inspect or raise ${cap} before resuming` })

test('max_model_calls shows in-place resume command', () => {
  const { text, codes } = paused('max_model_calls', '60/60')
  assert.ok(codes.includes(`bin/giraffe resume --max-model-calls 100 .giraffe/runs/${base.run_id}/run.jsonl`), codes.join('|'))
  assert.doesNotMatch(text, /cancel this run|limits are frozen/i)
  assert.doesNotMatch(text, /\/Users\/|\/home\//)
})

test('max_model_calls computes from limit, falls back, and uses placeholder without run id', () => {
  assert.ok(paused('max_model_calls', '10/20').codes.includes(`bin/giraffe resume --max-model-calls 60 .giraffe/runs/${base.run_id}/run.jsonl`))
  assert.ok(paused('max_model_calls', 'many', { run_id: undefined }).codes.includes('bin/giraffe resume --max-model-calls 100 <run.jsonl>'))
})

test('max_build_attempts shows in-place resume command', () => {
  const { text, codes } = paused('max_build_attempts', '5/5')
  assert.ok(codes.includes(`bin/giraffe resume --max-build-attempts 7 .giraffe/runs/${base.run_id}/run.jsonl`))
  assert.doesNotMatch(text, /cancel this run|limits are frozen/i)
  assert.ok(paused('max_build_attempts', 'x').codes.some(c => c.includes('--max-build-attempts 7 ')))
})

test('max_run_seconds shows elapsed, limit and an in-place resume command', () => {
  const { text, codes } = paused('max_run_seconds', '7201.3s/7200.0s')
  assert.ok(codes.includes(`bin/giraffe resume --max-run-seconds 10800 .giraffe/runs/${base.run_id}/run.jsonl`), codes.join('|'))
  assert.match(text, /Elapsed: 2h 1s \(7201\.3s\)/)
  assert.match(text, /Limit: 2h \(7200s\)/)
  assert.doesNotMatch(text, /cancel this run|limits are frozen/i)
})

test('max_run_seconds suggestion clears a long overrun and respects the ceiling', () => {
  const command = counts => paused('max_run_seconds', counts).codes.find(c => c.startsWith('bin/giraffe resume'))
  assert.match(command('900s/900.0s'), /--max-run-seconds 4500 /)
  assert.match(command('20000.5s/900.0s'), /--max-run-seconds 20601 /)
  assert.match(command('85000s/85000.0s'), /--max-run-seconds 86400 /)
  assert.match(command('unparseable'), /--max-run-seconds 10800 /)
  for (const [counts, message] of [['86400.2s/86400.0s', /already at 86400/], ['90000s/900.0s', /already used 90000s/]]) {
    const { text, codes } = paused('max_run_seconds', counts)
    assert.ok(!codes.some(c => c.startsWith('bin/giraffe resume')), counts)
    assert.match(text, message)
  }
})

test('a restored read-only run is never offered a resume command', () => {
  for (const [cap, counts] of [['max_run_seconds', '900s/900.0s'], ['max_model_calls', '60/60']]) {
    const { text, codes } = paused(cap, counts, { inspection: { read_only: true }, actions: [] })
    assert.ok(!codes.some(c => c.startsWith('bin/giraffe resume')), cap)
    assert.match(text, /restored copy is read-only/)
  }
})

test('subtracting reservations does not slip under a half cent', () => {
  assert.match(render({ ...samples[0], charged_usd: 3.025, reserved_usd: 3 }).text, /Settled spend\$0\.03 /)
})

test('unreserved spend is not rounded twice', () => {
  assert.match(render({ ...samples[0], charged_usd: 0.12496, reserved_usd: 0 }).text, /Run budget\$0\.12 /)
})

const footerText = extra => render({ ...samples[0], budget_usd: 25, ...extra }).text

test('footer separates settled spend from held reservations', () => {
  const split = footerText({ charged_usd: 9.84, reserved_usd: 2 })
  assert.match(split, /Settled spend\$7\.84 \/ \$25\.00/)
  assert.match(split, /Reserved \(held\)\$2\.00/)
  assert.doesNotMatch(split, /\$9\.84/)
  assert.match(footerText({ charged_usd: 9.84, reserved_usd: 2, settled_usd: 6 }), /Settled spend\$6\.00/)
})

test('footer without reservations keeps the run budget line, including legacy payloads', () => {
  for (const extra of [{ charged_usd: 7.84, reserved_usd: 0 }, { charged_usd: 7.84, reserved_usd: undefined }]) {
    const text = footerText(extra)
    assert.match(text, /Run budget\$7\.84 \/ \$25\.00/)
    assert.doesNotMatch(text, /Reserved|Settled/)
  }
})

test('completion cost never subtracts reservations twice', () => {
  const done = (stats, extra = {}) => footerText({ status: 'delivered', terminal: true, completion: { stats }, ...extra })
  // Engine run summary: charged_usd is already settled.
  assert.match(done({ charged_usd: 3, reserved_usd: 1 }), /cost \$3\.00 · \$1\.00 reserved/)
  // Completion record: cost_usd includes what is still held.
  assert.match(done({ cost_usd: 4 }, { charged_usd: 4, reserved_usd: 1 }), /cost \$3\.00 · \$1\.00 reserved/)
  assert.match(done({ cost_usd: 4 }, { charged_usd: 4, reserved_usd: 0 }), /cost \$4\.00/)
})

test('max_loop_ticks guidance is unchanged', () => {
  const { text } = paused('max_loop_ticks', '200/200')
  assert.match(text, /resolve the underlying loop before resuming/)
  assert.doesNotMatch(text, /bin\/giraffe resume/)
})

test('fix_round_limit guidance is unchanged', () => {
  const { text, codes } = render({ ...base, error: 'run stopped at BUILD: fix-round limit reached after 3 rounds' })
  assert.match(text, /choose Resume to run one more reviewed fix round/)
  assert.match(text, /max_fix_rounds itself must be raised/)
  assert.match(text, /cancel this run and start a fresh run with the updated configuration/)
  assert.ok(!codes.some(c => c.includes('bin/giraffe resume')))
})

test('sandbox guidance is unchanged', () => {
  const { text, codes } = render({ ...base, error: 'Claude BUILD sandbox failed: write denied (BUILD sandbox blocked access to a path)' })
  assert.match(text, /Add required write paths to shell_writes or allowed hosts to shell_domains/)
  assert.match(text, /set "build_sandbox": "off" in your config/)
  assert.ok(!codes.some(c => c.includes('bin/giraffe resume')))
})

// Bot feedback warnings.
function renderTab(run, tab) {
  const prev = globalThis.document
  const make = tag => ({
    tag: String(tag).toLowerCase(), className: '', dataset: {}, style: {}, attributes: {}, children: [],
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => sel === 'meter' && n.tag === 'meter') || null }
  })
  const walk = (n, acc = []) => { if (n && n.text === undefined) { acc.push(n); (n.children || []).forEach(c => walk(c, acc)) } return acc }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  try {
    const root = inspect({ run, preview: false, tab })
    const all = walk(root)
    return { text: textOf(root), items: all.filter(n => /doctor-check warn/.test(n.className)).map(textOf), tags: all.map(n => n.tag),
      lists: all.filter(n => /doctor-checks/.test(n.className)).length, notices: all.filter(n => /(^|\s)notice(\s|$)/.test(n.className)).length }
  } finally { globalThis.document = prev }
}

test('bot warnings render deduped, scrubbed, as literal text', () => {
  const nodes = [{ id: 'BOT-FEEDBACK', artifacts: [], attempts: [{ warnings: ['Account notice'], timed_out_bot_reviewers: ['rev-b'] }] }]
  const run = { ...samples[0], nodes: [...samples[0].nodes.filter(n => n.id !== 'BOT-FEEDBACK'), ...nodes],
    bot_feedback_warnings: ['Account notice', { message: 'see /Users/example/x/y and ~/secret' }, { detail: '<img src=x onerror=alert(1)>' }, '  '],
    completion: { bot_feedback_warnings: ['Account notice'], timed_out_bot_reviewers: [{ reviewer: 'rev-a' }] },
    timed_out_bot_reviewers: ['rev-a'] }
  const { items, text, tags } = renderTab(run, 'Workflow')
  assert.deepEqual(items, ['Account notice', 'see <local path> and <local path>', '<img src=x onerror=alert(1)>', 'Bot reviewer timed out: rev-a', 'Bot reviewer timed out: rev-b'])
  assert.doesNotMatch(text, /example|secret/)
  assert.ok(!tags.includes('img') && !tags.includes('script'))
  assert.equal(renderTab(run, 'Artifacts').items.length, 0)
})

test('no bot warning notice when absent or empty', () => {
  const control = renderTab({ ...samples[0], bot_feedback_warnings: ['control warning'] }, 'Workflow')
  assert.deepEqual(control.items, ['control warning'])
  const baseline = renderTab({ ...samples[0] }, 'Workflow')
  assert.equal(control.lists, baseline.lists + 1)
  assert.equal(control.notices, baseline.notices + 1)
  for (const extra of [{}, { bot_feedback_warnings: [], timed_out_bot_reviewers: [''], completion: {} }, { bot_feedback_warnings: 'nope' }]) {
    const r = renderTab({ ...samples[0], ...extra }, 'Workflow')
    assert.equal(r.items.length, 0)
    assert.equal(r.lists, baseline.lists)
    assert.equal(r.notices, baseline.notices)
  }
})

test('resume suggestions are capped at the engine ceilings and omitted at them', () => {
  assert.ok(paused('max_model_calls', '480/480').codes.some(c => c.includes('--max-model-calls 500 ')))
  assert.ok(paused('max_build_attempts', '19/19').codes.some(c => c.includes('--max-build-attempts 20 ')))
  for (const [cap, counts] of [['max_model_calls', '500/500'], ['max_model_calls', '620/620'], ['max_build_attempts', '20/20']]) {
    const { text, codes } = paused(cap, counts)
    assert.ok(!codes.some(c => c.includes('bin/giraffe resume')), cap)
    assert.match(text, /already at/)
    assert.match(text, /cancel this run first, then raise .* in the configuration this workspace uses \(your configured override/)
    assert.doesNotMatch(text, /config\/orca\.json|\.giraffe\/config\.yml|then cancel this run and start/)
  }
})

test('resume guide tells operators to substitute their executable and journal path', () => {
  assert.match(paused('max_model_calls', '60/60').text, /in place of bin\/giraffe[\s\S]*custom runs_dir/)
})

test('Run Inspector shows Auspecs selector summary pill and fallback hint without altering non-selector runs', () => {
  const plain = renderTab(samples[0], 'Workflow')
  assert.doesNotMatch(plain.text, /Selector ·|Fallback · full suite/)

  const withFallback = renderTab({
    ...samples[0],
    nodes: [
      ...samples[0].nodes,
      {
        id: 'TEST-SELECT',
        kind: 'tool',
        name: 'Select tests',
        status: 'completed',
        dependencies: [],
        artifacts: [],
        attempts: [],
        report: {
          tool: 'auspecs',
          selection: {
            status: 'fallback',
            reason_code: 'audit_invalid',
            action: 'ran the full configured test set',
            selected: []
          }
        }
      }
    ]
  }, 'Workflow')
  assert.match(withFallback.text, /Fallback · full suite/)
  assert.match(withFallback.text, /audit_invalid/)
})

test('browser run list renders project, parent, settled/held cost, selector, and legacy rows safely', () => {
  const prev = globalThis.document
  const make = tag => ({
    tag: String(tag).toLowerCase(), className: '', dataset: {}, style: {}, attributes: {}, children: [], title: '',
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) || null }
  })
  const walk = (n, acc = []) => { if (n && n.text === undefined) { acc.push(n); (n.children || []).forEach(c => walk(c, acc)) } return acc }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  try {
    const list = browser({
      preview: false,
      setup: false,
      rows: [
        {
          run_id: '11111111-0000-4000-8000-000000000001',
          created_at: '2026-12-22T18:05:00Z',
          status: 'running',
          kind: 'project',
          project_mode: 'stack',
          child_count: 2,
          delivered_count: 2,
          child_launch_error_count: 2,
          charged_usd: 9.84,
          reserved_usd: 2,
          ticket: { id: 'PROJ-1', title: 'Checkout stack' }
        },
        {
          run_id: '22222222-0000-4000-8000-000000000002',
          created_at: '2026-12-22T18:04:00Z',
          status: 'running',
          parent_run_id: '11111111-0000-4000-8000-000000000001',
          settled_usd: 0.0045,
          reserved_usd: 0,
          selector: { test_count: 13, fallback: false },
          ticket: { id: 'DEMO-1', title: 'Narrowed child' }
        },
        {
          run_id: '33333333-0000-4000-8000-000000000003',
          created_at: '2026-12-22T18:03:00Z',
          status: 'paused',
          selector: { test_count: 0, fallback: true, reason_code: 'audit_invalid' },
          ticket: { id: 'DEMO-2', title: 'Fallback run' }
        },
        {
          run_id: '44444444-0000-4000-8000-000000000004',
          created_at: '2026-12-22T18:02:00Z',
          status: 'delivered',
          ticket: { id: 'LEG-1', title: 'Legacy run' }
        }
      ]
    })
    const rows = walk(list).filter(n => n.className.split(/\s+/).includes('run-row'))
    assert.equal(rows.length, 4)

    assert.match(textOf(rows[0]), /Stack · 2\/2/)
    assert.match(textOf(rows[0]), /2 errors/)
    assert.match(textOf(rows[0]), /\$7\.84 \(\+\$2\.00 held\)/)
    assert.doesNotMatch(textOf(rows[0]), /\$9\.84/)

    assert.match(textOf(rows[1]), /13 tests/)
    assert.match(textOf(rows[1]), /child of 11111111/)
    assert.match(textOf(rows[1]), /\$0\.0045/)

    assert.match(textOf(rows[2]), /fallback/)
    assert.doesNotMatch(textOf(rows[2]), /child of|\$/)

    assert.equal(rows[3].children.length, 3, 'legacy rows keep their exact 3-row DOM shape')
    assert.doesNotMatch(textOf(rows[3]), /Stack|Prototype|child of|tests|fallback|\$/)
  } finally {
    globalThis.document = prev
  }
})

test('browser enriches the selected lean catalog row from state.run without altering rowStatus', () => {
  const prev = globalThis.document
  const make = tag => ({
    tag: String(tag).toLowerCase(), className: '', dataset: {}, style: {}, attributes: {}, children: [], title: '',
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) || null }
  })
  const walk = (n, acc = []) => { if (n && n.text === undefined) { acc.push(n); (n.children || []).forEach(c => walk(c, acc)) } return acc }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  try {
    const parentId = '11111111-0000-4000-8000-000000000001'
    const child1 = '11111111-0000-4000-8000-000000000002'
    const child2 = '11111111-0000-4000-8000-000000000003'
    const list = browser({
      preview: false,
      setup: false,
      rows: [
        { run_id: parentId, created_at: '2026-12-22T18:05:00Z', status: 'draft_pr', revision: 3, kind: 'project', ticket: { id: 'PROJ-1', title: 'Lean catalog stack' } },
        { run_id: child1, created_at: '2026-12-22T18:04:00Z', status: 'delivered', parent_run_id: parentId, ticket: { id: 'DEMO-1', title: 'Delivered child' } }
      ],
      run: {
        ...samples[0],
        run_id: parentId,
        revision: 3,
        status: 'running',
        kind: 'project',
        project_mode: 'stack',
        charged_usd: 9.84,
        reserved_usd: 2,
        settled_usd: 7.84,
        child_launch_errors: { 'DEMO-2': 'launch failed' },
        children: [
          { node: 'DEMO-1', child_run_id: child1, run_state: 'running' },
          { node: 'DEMO-2', child_run_id: child2, run_state: 'not_started' }
        ],
        nodes: [
          { id: 'SELECT', kind: 'tool', selector: { tests: Array.from({ length: 13 }, (_, i) => ({ path: `test/t_${i}.rb` })), fallback: false, reason: 'narrowed' }, artifacts: [], attempts: [] }
        ]
      }
    })
    const rows = walk(list).filter(n => n.className.split(/\s+/).includes('run-row'))
    assert.match(textOf(rows[0]), /Stack · 1\/2/)
    assert.match(textOf(rows[0]), /1 error/)
    assert.match(textOf(rows[0]), /13 tests/)
    assert.match(textOf(rows[0]), /\$7\.84 \(\+\$2\.00 held\)/)
    assert.match(textOf(rows[0]), /Unconfirmed/, 'rowStatus stays anchored to the catalog row')
    assert.match(textOf(rows[1]), /child of 11111111/)
  } finally {
    globalThis.document = prev
  }
})

function renderBrowser(state) {
  const prev = globalThis.document
  const make = tag => ({
    tag: String(tag).toLowerCase(), className: '', dataset: {}, style: {}, attributes: {}, children: [], title: '',
    get childNodes() { return this.children },
    append(...items) { for (const i of items) if (i != null && i !== false) this.children.push(typeof i === 'object' ? i : { text: String(i) }) },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) { return walk(this).find(n => sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) || null }
  })
  const walk = (n, acc = []) => { if (n && n.text === undefined) { acc.push(n); (n.children || []).forEach(c => walk(c, acc)) } return acc }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  try {
    const list = browser({ preview: false, setup: false, ...state })
    const rows = walk(list).filter(n => n.className.split(/\s+/).includes('run-row'))
    return { rows, texts: rows.map(textOf) }
  } finally {
    globalThis.document = prev
  }
}

test('browse mode clears stale held cost when catalog revision advances past state.run (PR #18 regression)', () => {
  const runId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const staleSnapshot = {
    ...samples[0],
    run_id: runId,
    revision: 3,
    status: 'running',
    kind: 'project',
    project_mode: 'stack',
    charged_usd: 2.0,
    settled_usd: 0.0,
    reserved_usd: 2.0,
    child_launch_errors: { 'DEMO-1': 'stale error' },
    children: [{ node: 'DEMO-1', child_run_id: 'c1', run_state: 'running' }],
    selector_summary: { selected_count: 3, total_count: 50, fallback: false }
  }

  // Case 1: lean catalog row advances from rev 3 -> rev 4 with no cost/project/selector fields
  const leanRev4 = renderBrowser({
    rows: [{ run_id: runId, created_at: '2026-12-22T18:05:00Z', status: 'running', revision: 4, kind: 'project', ticket: { id: 'PRJ-1', title: 'Settling run' } }],
    run: staleSnapshot
  })
  assert.doesNotMatch(leanRev4.texts[0], /held|\$2\.00/, 'stale $2.00 held must not stay frozen at rev 4')
  assert.doesNotMatch(leanRev4.texts[0], /1 error|sel:3\/50|Stack ·/, 'stale project/selector overlays must not leak onto rev 4')

  // Case 2: enriched catalog row advances from rev 3 -> rev 4 with settled cost and zero held
  const enrichedRev4 = renderBrowser({
    rows: [{
      run_id: runId,
      created_at: '2026-12-22T18:05:00Z',
      status: 'delivered',
      revision: 4,
      settled_usd: 2.0,
      reserved_usd: 0,
      ticket: { id: 'PRJ-1', title: 'Settling run' }
    }],
    run: staleSnapshot
  })
  assert.match(enrichedRev4.texts[0], /\$2\.00/)
  assert.doesNotMatch(enrichedRev4.texts[0], /held/)

  // Case 3: null/undefined revision mismatch never overlays stale snapshot data
  for (const [rowRev, snapRev] of [[undefined, 3], [3, undefined], [null, 3], [3, null], [undefined, undefined], [null, null]]) {
    const out = renderBrowser({
      rows: [{ run_id: runId, created_at: '2026-12-22T18:05:00Z', status: 'running', revision: rowRev, ticket: { id: 'PRJ-1', title: 'Missing rev' } }],
      run: { ...staleSnapshot, revision: snapRev }
    })
    assert.doesNotMatch(out.texts[0], /held|\$2\.00|sel:3\/50/, `rowRev=${rowRev} snapRev=${snapRev}`)
  }

  // Case 4: matching revisions still prefer the catalog row's own enriched fields without mixing
  const sameRevPrecedence = renderBrowser({
    rows: [{
      run_id: runId,
      created_at: '2026-12-22T18:05:00Z',
      status: 'running',
      revision: 3,
      kind: 'project',
      project_mode: 'prototype',
      children_total: 4,
      children_delivered: 4,
      child_launch_errors_count: 0,
      settled_usd: 2.0,
      reserved_usd: 0,
      selector_summary: { selected_count: 16, total_count: 481, fallback: false },
      ticket: { id: 'PRJ-1', title: 'Fresh catalog wins' }
    }],
    run: staleSnapshot
  })
  assert.match(sameRevPrecedence.texts[0], /Prototype · 4\/4/)
  assert.doesNotMatch(sameRevPrecedence.texts[0], /Stack|1 error|held|sel:3\/50/)
  assert.match(sameRevPrecedence.texts[0], /\$2\.00/)
  assert.match(sameRevPrecedence.texts[0], /sel:16\/481/)
})

test('unselected browse rows render enriched Observer::Catalog metadata with no state.run', () => {
  const stackId = 'bbbbbbbb-0000-4000-8000-000000000001'
  const protoId = 'bbbbbbbb-0000-4000-8000-000000000002'
  const childId = 'bbbbbbbb-0000-4000-8000-000000000003'
  const fbId = 'bbbbbbbb-0000-4000-8000-000000000004'

  const { texts } = renderBrowser({
    run: null,
    rows: [
      {
        run_id: stackId,
        created_at: '2026-12-22T18:10:00Z',
        status: 'running',
        kind: 'project',
        workflow: { project_mode: 'stack' },
        children_total: 5,
        children_delivered: 2,
        child_launch_errors_count: 1,
        settled_usd: 3.5,
        reserved_usd: 1.25,
        ticket: { id: 'STK-1', title: 'Stack rollup' }
      },
      {
        run_id: protoId,
        created_at: '2026-12-22T18:09:00Z',
        status: 'running',
        kind: 'project',
        project_mode: 'prototype',
        children: [{ node: 'project', child_run_id: childId, run_state: 'running' }],
        child_launch_errors: ['sandbox denied'],
        cost_usd: 4.0,
        reserved_usd: 1.0,
        ticket: { id: 'PRO-1', title: 'Prototype rollup' }
      },
      {
        run_id: childId,
        created_at: '2026-12-22T18:08:00Z',
        status: 'delivered',
        parent_run_id: stackId,
        settled_usd: 0.75,
        reserved_usd: 0,
        selector_summary: { role: 'selector', tool: 'auspecs', selected_count: 16, total_count: 481, fallback: false, ran_count: 16 },
        ticket: { id: 'ISS-1', title: 'Child with selector' }
      },
      {
        run_id: fbId,
        created_at: '2026-12-22T18:07:00Z',
        status: 'paused',
        selector_summary: { role: 'selector', tool: 'auspecs', fallback: true, reason: 'plan_full: config changed', ran_count: 481 },
        ticket: { id: 'ISS-2', title: 'Fallback selector row' }
      }
    ]
  })

  assert.match(texts[0], /Stack · 2\/5/)
  assert.match(texts[0], /1 error/)
  assert.match(texts[0], /\$3\.50 \(\+\$1\.25 held\)/)

  assert.match(texts[1], /Prototype · 1\/1/)
  assert.match(texts[1], /1 error/)
  assert.match(texts[1], /\$3\.00 \(\+\$1\.00 held\)/)

  assert.match(texts[2], /child of bbbbbbbb/)
  assert.match(texts[2], /\$0\.75/)
  assert.doesNotMatch(texts[2], /held/)
  assert.match(texts[2], /sel:16\/481/)

  assert.match(texts[3], /sel:fallback\(plan_full\)/)
})
