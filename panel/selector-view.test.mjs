import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FALLBACK_REASONS,
  MAX_VISIBLE_TESTS,
  extractRunSelector,
  extractSelectorPayload,
  parseFallbackReason,
  renderSelectorArtifact,
  selectorRowBadge,
  selectorSummaryPill
} from './selector-view.mjs'
import { readable } from './artifact.mjs'
import { inspect } from './view.mjs'
import { samples } from './sample.mjs'

async function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const makeNode = tag => ({
    tag: String(tag).toLowerCase(),
    className: '',
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    open: false,
    title: '',
    get childNodes() { return this.children },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue
        this.children.push(typeof item === 'object' ? item : { text: String(item) })
      }
    },
    replaceChildren(...items) {
      this.children = []
      this.append(...items)
    },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) {
      return walk(this).find(n => sel === 'meter' && n.tag === 'meter') || null
    }
  })
  const walk = (n, acc = []) => {
    if (!n || n.text !== undefined) return acc
    acc.push(n)
    for (const c of n.children || []) walk(c, acc)
    return acc
  }
  const textOf = n => n.text ?? (n.children || []).map(textOf).join('')
  globalThis.document = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag)
  }
  try { return await fn({ walk, textOf }) } finally { globalThis.document = prevDoc }
}

const ALL_21_CODES = [
  'audit_invalid',
  'audit_changed',
  'audit_linked',
  'refs_unresolved',
  'candidate_stale',
  'node_overrides',
  'planner_unavailable',
  'planner_limit',
  'planner_failed',
  'plan_malformed',
  'plan_unsupported',
  'plan_full',
  'base_mismatch',
  'candidate_mismatch',
  'inventory_mismatch',
  'selection_empty',
  'required_missing',
  'selection_too_large',
  'selection_unsafe',
  'invalid_request',
  'adapter_error'
]

test('FALLBACK_REASONS covers all 21 bundled Giraffe::Auspecs Plan v1 fallback codes', () => {
  for (const code of ALL_21_CODES) {
    assert.ok(Object.hasOwn(FALLBACK_REASONS, code), `missing fallback explanation for ${code}`)
    assert.ok(FALLBACK_REASONS[code].length > 20, `explanation too short for ${code}`)
  }
  assert.match(FALLBACK_REASONS.audit_invalid, /audit/i)
  assert.match(FALLBACK_REASONS.planner_unavailable, /auspecs|--planner/i)
  assert.match(FALLBACK_REASONS.node_overrides, /NODE_OPTIONS|NODE_PATH/)
})

test('parseFallbackReason extracts machine codes, scrubs local paths, and handles unknown codes safely', () => {
  const known = parseFallbackReason('audit_invalid: missing /Users/example/repo/auspecs.json')
  assert.equal(known.code, 'audit_invalid')
  assert.equal(known.detail, 'missing <local path>')
  assert.equal(known.explanation, FALLBACK_REASONS.audit_invalid)

  const bare = parseFallbackReason('plan_full')
  assert.equal(bare.code, 'plan_full')
  assert.equal(bare.detail, '')
  assert.equal(bare.explanation, FALLBACK_REASONS.plan_full)

  const unknown = parseFallbackReason('future_reason: planner reported surprise')
  assert.equal(unknown.code, 'future_reason')
  assert.equal(unknown.detail, 'planner reported surprise')
  assert.match(unknown.explanation, /narrowing was skipped/i)

  const proto = parseFallbackReason('weird', 'toString')
  assert.equal(proto.code, 'toString')
  assert.match(proto.explanation, /narrowing was skipped/i)

  const explicit = parseFallbackReason('ran the full configured test set', 'node_overrides')
  assert.equal(explicit.code, 'node_overrides')
  assert.equal(explicit.detail, 'ran the full configured test set')
  assert.equal(explicit.explanation, FALLBACK_REASONS.node_overrides)
})

test('narrowed selection artifact renders badge, per-test reasons, and truncates large lists with +K more', async () => {
  const tests = Array.from({ length: 20 }, (_, i) => ({
    path: `test/unit/module_${String(i + 1).padStart(2, '0')}_test.rb`,
    reason: `changed path lib/module_${i + 1}.rb`
  }))
  const record = {
    family: 'tool_result',
    content: {
      tool: 'auspecs',
      outputs: {
        tests,
        fallback: false,
        reason: 'selected 20 test path(s) from 120 audited check(s)'
      }
    }
  }
  const info = extractSelectorPayload(record)
  assert.equal(info.kind, 'narrowed')
  assert.equal(info.wrapped, true)
  assert.equal(info.tests.length, 20)

  await withFakeDom(({ walk, textOf }) => {
    const view = readable(record)
    const all = walk(view)
    const full = textOf(view)
    assert.match(full, /Selector · 20 tests/)
    assert.match(full, /Narrowed/)
    assert.match(full, /selected 20 test path\(s\) from 120 audited check\(s\)/)
    assert.match(full, /module_01_test\.rb/)
    assert.match(full, /changed path lib\/module_1\.rb/)
    assert.match(full, new RegExp(`\\+${20 - MAX_VISIBLE_TESTS} more tests`))

    const details = all.filter(n => n.tag === 'details')
    assert.equal(details.length, 2)
    assert.equal(details[0].open, true, 'primary selected-tests section is open')
    assert.equal(details[1].open, false, 'overflow +K more section starts collapsed')

    // Ensure outputs.tests/fallback/reason are not duplicated as raw generic sections
    assert.ok(!all.some(n => n.tag === 'summary' && textOf(n).includes('Outputs')))
    assert.match(full, /auspecs/)
  })
})

test('singular test label and string-only entries render cleanly', async () => {
  const info = extractSelectorPayload({
    family: 'selector',
    content: {
      tests: ['tests/only_test.mjs'],
      fallback: false,
      reason: 'selected 1 test path(s) from 5 audited check(s)'
    }
  })
  await withFakeDom(({ textOf, walk }) => {
    const nodes = renderSelectorArtifact(info)
    const text = nodes.map(textOf).join(' ')
    assert.match(text, /Selector · 1 test/)
    assert.doesNotMatch(text, /1 tests/)
    assert.match(text, /tests\/only_test\.mjs/)
    assert.equal(nodes.flatMap(n => walk(n)).filter(n => n.tag === 'details').length, 1)
  })
})

test('fallback selector artifacts render amber badge, exact code, explanation, and treat empty tests with reason as fallback', async () => {
  const cases = [
    {
      content: { tests: [], fallback: true, reason: 'audit_invalid: the audit file is missing or is not JSON' },
      code: 'audit_invalid',
      match: /Generate or fix the audit file/i
    },
    {
      content: { tests: [], fallback: true, reason: 'planner_unavailable: the Auspecs command could not be started' },
      code: 'planner_unavailable',
      match: /--planner/i
    },
    {
      content: { tests: [], fallback: true, reason: 'node_overrides: NODE_OPTIONS can change what tests load' },
      code: 'node_overrides',
      match: /NODE_OPTIONS/
    },
    {
      content: { tests: [], reason: 'plan_full: the planner chose the full suite (config_changed)' },
      code: 'plan_full',
      match: /declined to narrow/i
    },
    {
      content: { tests: [], fallback: false, reason: 'unexpected empty result' },
      code: '',
      match: /narrowing was skipped/i
    },
    {
      content: { tests: [], fallback: true, reason: 'custom_unknown_code: something new happened' },
      code: 'custom_unknown_code',
      match: /narrowing was skipped/i
    }
  ]

  for (const item of cases) {
    await withFakeDom(({ walk, textOf }) => {
      const view = readable({ family: 'auspecs_selector', content: item.content })
      const all = walk(view)
      const text = textOf(view)
      assert.ok(all.some(n => n.className === 'badge paused' && textOf(n) === 'Fallback · full suite'), text)
      if (item.code) assert.ok(text.includes(item.code), `missing ${item.code} in ${text}`)
      assert.match(text, item.match)
    })
  }
})

test('selector renderer escapes HTML/XSS payloads in paths, reasons, and fallback codes as literal text nodes', async () => {
  const xssPath = '<img src=x onerror=alert(1)>test/bad.rb'
  const xssReason = '<script>alert("xss")</script>'
  await withFakeDom(({ walk, textOf }) => {
    const narrowed = readable({
      family: 'selector',
      content: {
        tests: [{ path: xssPath, reason: xssReason }],
        fallback: false,
        reason: xssReason
      }
    })
    const nTags = walk(narrowed).map(n => n.tag)
    assert.ok(!nTags.includes('img') && !nTags.includes('script'))
    assert.ok(textOf(narrowed).includes(xssPath))
    assert.ok(textOf(narrowed).includes(xssReason))

    const fb = readable({
      family: 'selector',
      content: {
        tests: [],
        fallback: true,
        reason: '<svg onload=alert(1)>: /Users/example/path <script>x</script>'
      }
    })
    const fTags = walk(fb).map(n => n.tag)
    assert.ok(!fTags.includes('svg') && !fTags.includes('script'))
    assert.ok(!textOf(fb).includes('/Users/example'))
    assert.ok(textOf(fb).includes('<svg onload=alert(1)>'))
    assert.ok(textOf(fb).includes('<local path>'))
  })
})

test('malformed and non-selector payloads return null and preserve generic rendering', () => {
  assert.equal(extractSelectorPayload(null), null)
  assert.equal(extractSelectorPayload({ family: 'verification', content: { tests: [], fallback: true, reason: 'x' } }), null)
  assert.equal(extractSelectorPayload({ family: 'bot_feedback', content: { tests: [], fallback: true, reason: 'x' } }), null)
  assert.equal(extractSelectorPayload({ family: 'other', content: { note: 'hello' } }), null)
  assert.equal(extractSelectorPayload({ family: 'other', content: { tests: 'not-an-array' } }), null)
  assert.equal(extractRunSelector(samples[0]), null)
})

test('Run Inspector summary pill surfaces narrowed and fallback selector state from run snapshots', async () => {
  const narrowedRun = {
    ...samples[0],
    nodes: [
      ...samples[0].nodes,
      {
        id: 'SELECT-TESTS',
        kind: 'tool',
        name: 'Select tests',
        status: 'completed',
        dependencies: [],
        artifacts: [],
        attempts: [],
        report: {
          tool: 'auspecs',
          selection: {
            status: 'applied',
            action: 'ran only the selected tests',
            selected: [
              { path: 'test/a_test.rb', reason: 'direct match' },
              { path: 'test/b_test.rb', reason: 'import chain' },
              { path: 'test/c_test.rb', reason: 'always run' }
            ]
          }
        }
      }
    ]
  }
  const fallbackRun = {
    ...samples[0],
    nodes: [
      ...samples[0].nodes,
      {
        id: 'SELECT-TESTS',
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
            reason_code: 'planner_unavailable',
            action: 'ran the full configured test set',
            selected: []
          }
        }
      }
    ]
  }

  await withFakeDom(({ walk, textOf }) => {
    assert.equal(selectorSummaryPill(samples[0]), null)

    const narrowedTree = inspect({ run: narrowedRun, tab: 'Workflow', preview: false })
    const narrowedText = textOf(narrowedTree)
    assert.match(narrowedText, /Selector · 3 tests/)
    assert.match(narrowedText, /Narrowed/)

    const fallbackTree = inspect({ run: fallbackRun, tab: 'Workflow', preview: false })
    const fallbackAll = walk(fallbackTree)
    const fallbackText = textOf(fallbackTree)
    assert.ok(fallbackAll.some(n => n.className === 'badge paused' && textOf(n) === 'Fallback · full suite'))
    assert.match(fallbackText, /planner_unavailable/)
  })
})

test('expanded fallback step with zero tests ran does not claim the full suite executed', async () => {
  const zeroRanRun = {
    ...samples[0],
    nodes: [
      ...samples[0].nodes,
      {
        id: 'RUN-TESTS',
        kind: 'tool',
        name: 'Run tests',
        status: 'failed',
        run_state: 'failed',
        dependencies: [],
        artifacts: [],
        attempts: [],
        report: {
          tool: 'runner',
          selection: {
            status: 'fallback',
            reason_code: 'selection_empty',
            action: 'ran the full configured test set',
            selected: [],
            ran: []
          }
        }
      }
    ]
  }
  await withFakeDom(({ walk, textOf }) => {
    const tree = inspect({ run: zeroRanRun, tab: 'Workflow', node: 'RUN-TESTS', preview: false })
    const all = walk(tree)
    const full = textOf(tree)
    assert.ok(all.some(n => n.className === 'badge failed' && textOf(n) === 'Fallback · no tests ran'))
    assert.match(full, /No tests ran\. This is not a pass\./)
    assert.match(full, /narrowing was skipped/i)
    assert.doesNotMatch(full, /so the full suite ran/i)
  })
})

test('truncated selector payloads display true total count on summary pill and artifact card', async () => {
  const tests24 = Array.from({ length: 24 }, (_, i) => ({
    path: `test/unit/spec_${String(i + 1).padStart(2, '0')}_test.rb`,
    reason: `touched lib/spec_${i + 1}.rb`
  }))

  // Exact giraffe-rb PR #100 shape on node.selector (truncated inside selector object)
  const runWithNodeSelector = {
    ...samples[0],
    nodes: [
      ...samples[0].nodes,
      {
        id: 'SELECT-TESTS',
        kind: 'tool',
        name: 'Select tests',
        status: 'completed',
        dependencies: [],
        artifacts: [],
        attempts: [],
        selector: {
          role: 'selector',
          tool: 'auspecs',
          tests: tests24,
          fallback: false,
          reason: 'selected 35 test path(s) from 120 audited check(s)',
          truncated: { 'outputs.tests': 35 }
        }
      }
    ]
  }

  // Exact giraffe-rb PR #100 shape on runs.artifact response (truncated sibling of content)
  const artifactRecord = {
    family: 'tool_result',
    limited: true,
    truncated: { 'outputs.tests': 35 },
    content: {
      tool: 'auspecs',
      role: 'selector',
      outputs: {
        tests: tests24,
        fallback: false,
        reason: 'selected 35 test path(s) from 120 audited check(s)'
      }
    }
  }

  const info = extractSelectorPayload(artifactRecord)
  assert.equal(info.kind, 'narrowed')
  assert.equal(info.tests.length, 24)
  assert.equal(info.totalCount, 35)
  assert.equal(info.truncated, true)

  await withFakeDom(({ walk, textOf }) => {
    const tree = inspect({ run: runWithNodeSelector, tab: 'Workflow', preview: false })
    const summaryText = textOf(tree)
    assert.match(summaryText, /Selector · 35 tests/)
    assert.doesNotMatch(summaryText, /Selector · 24 tests/)

    const pill = selectorSummaryPill(runWithNodeSelector)
    assert.equal(pill.title, 'Showing 24 of 35 selected tests')

    const view = readable(artifactRecord)
    const all = walk(view)
    const full = textOf(view)
    assert.match(full, /Selector · 35 tests/)
    assert.match(full, /Showing 24 of 35 selected tests/)
    assert.match(full, /\+16 more tests/)
    const countSpan = all.find(n => n.tag === 'span' && n.className === 'count')
    assert.equal(textOf(countSpan), '24 of 35')
    assert.ok(!all.some(n => n.tag === 'summary' && textOf(n).includes('Truncated')))
  })
})

test('truncated selector edge cases handle boolean, numeric, smaller-than-visible, unwrapped, and XSS inputs safely', async () => {
  const tests3 = [
    { path: 'test/a_test.rb', reason: 'r1' },
    { path: 'test/b_test.rb', reason: 'r2' },
    { path: 'test/c_test.rb', reason: 'r3' }
  ]

  // Boolean true without explicit total
  const boolInfo = extractSelectorPayload({
    family: 'selector',
    content: { tests: tests3, fallback: false, reason: 'narrowed', truncated: true }
  })
  assert.equal(boolInfo.totalCount, 3)
  assert.equal(boolInfo.truncated, true)

  // Numeric total
  const numInfo = extractSelectorPayload({
    family: 'selector',
    content: { tests: tests3, fallback: false, reason: 'narrowed', truncated: 12 }
  })
  assert.equal(numInfo.totalCount, 12)
  assert.equal(numInfo.truncated, true)

  // Unwrapped object keyed by 'tests'
  const unwrappedInfo = extractSelectorPayload({
    family: 'selector',
    content: { tests: tests3, fallback: false, reason: 'narrowed', truncated: { tests: 9 } }
  })
  assert.equal(unwrappedInfo.totalCount, 9)
  assert.equal(unwrappedInfo.truncated, true)

  // Smaller-than-visible or malformed/XSS truncated values are ignored cleanly
  const badValues = [
    { 'outputs.tests': 2 },
    { 'outputs.tests': '<script>alert(1)</script>' },
    { 'outputs.tests': -5 },
    { 'outputs.tests': 3.5 },
    { other_field: 99 },
    false,
    0,
    '35'
  ]
  for (const bad of badValues) {
    const info = extractSelectorPayload({
      family: 'selector',
      content: { tests: tests3, fallback: false, reason: 'narrowed', truncated: bad }
    })
    assert.equal(info.totalCount, 3, JSON.stringify(bad))
    assert.equal(info.truncated, false, JSON.stringify(bad))
  }

  // Selector with non-selector truncated key keeps other_field visible instead of hiding it
  const mixed = extractSelectorPayload({
    family: 'selector',
    content: { tests: tests3, fallback: false, reason: 'narrowed', truncated: { other_field: 99 } }
  })
  assert.ok(!mixed.handledKeys.includes('truncated'))

  await withFakeDom(({ walk, textOf }) => {
    const boolNodes = renderSelectorArtifact(boolInfo)
    const boolText = boolNodes.map(textOf).join(' ')
    assert.match(boolText, /Selector · 3\+ tests/)
    assert.match(boolText, /Showing first 3 selected tests \(truncated\)/)

    const numNodes = renderSelectorArtifact(numInfo)
    const numText = numNodes.map(textOf).join(' ')
    assert.match(numText, /Selector · 12 tests/)
    assert.match(numText, /Showing 3 of 12 selected tests/)

    const xssView = readable({
      family: 'selector',
      content: {
        tests: tests3,
        fallback: false,
        reason: 'ok',
        truncated: { 'outputs.tests': '<img src=x onerror=alert(1)>' }
      }
    })
    assert.ok(!walk(xssView).some(n => n.tag === 'img'))
    assert.match(textOf(xssView), /Selector · 3 tests/)
  })
})

test('selectorRowBadge renders compact Observer::Catalog selector_summary shapes and prefers them over snapshots', async () => {
  await withFakeDom(({ textOf }) => {
    const narrowed = selectorRowBadge({
      selector_summary: {
        role: 'selector',
        tool: 'auspecs',
        selected_count: 16,
        total_count: 481,
        truncated: false,
        fallback: false,
        reason: 'selected 16 from 481',
        ran_count: 16
      },
      // Should be ignored when selector_summary is present
      selector: { test_count: 99, fallback: false }
    })
    assert.equal(narrowed.className, 'badge current')
    assert.equal(textOf(narrowed), 'sel:16/481')
    assert.match(narrowed.title, /16 of 481 tests · ran 16/)

    const truncated = selectorRowBadge({
      selector_summary: { selected_count: 24, total_count: 481, truncated: true, fallback: false }
    })
    assert.equal(textOf(truncated), 'sel:24/481')
    assert.match(truncated.title, /truncated/)

    const selectedOnly = selectorRowBadge({
      selector_summary: { selected_count: 8, truncated: true, fallback: false }
    })
    assert.equal(textOf(selectedOnly), 'sel:8+')

    const zeroRan = selectorRowBadge({
      selector_summary: { selected_count: 16, total_count: 481, fallback: false, ran_count: 0 }
    })
    assert.equal(zeroRan.className, 'badge failed')
    assert.equal(textOf(zeroRan), 'sel:16/481')
    assert.match(zeroRan.title, /no tests ran/)

    const fbCode = selectorRowBadge({
      selector_summary: {
        role: 'selector',
        tool: 'auspecs',
        selected_count: 0,
        total_count: 481,
        fallback: true,
        reason: 'plan_full: config changed',
        ran_count: 481
      }
    })
    assert.equal(fbCode.className, 'badge paused')
    assert.equal(textOf(fbCode), 'sel:fallback(plan_full)')
    assert.match(fbCode.title, /plan_full:/)
    assert.match(fbCode.title, /ran 481/)

    const fbBare = selectorRowBadge({ selector_summary: { fallback: true } })
    assert.equal(textOf(fbBare), 'sel:fallback')

    const fbZeroRan = selectorRowBadge({
      selector_summary: { fallback: true, reason: 'selection_empty', ran_count: 0 }
    })
    assert.equal(fbZeroRan.className, 'badge failed')
    assert.equal(textOf(fbZeroRan), 'sel:fallback(selection_empty)')
    assert.match(fbZeroRan.title, /no tests ran/)

    // Empty/malformed summary falls through cleanly to legacy compact selector
    const fallbackLegacy = selectorRowBadge({
      selector_summary: {},
      selector: { test_count: 5, fallback: false }
    })
    assert.equal(textOf(fallbackLegacy), '5 tests')

    // XSS payload in reason stays plain text inside badge title / text
    const xss = selectorRowBadge({
      selector_summary: { fallback: true, reason: '<img src=x>: /Users/example/secret' }
    })
    assert.equal(xss.tag, 'span')
    assert.ok(!xss.title.includes('/Users/example'))
    assert.ok(xss.title.includes('<local path>'))
  })
})
