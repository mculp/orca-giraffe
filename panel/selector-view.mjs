// Renders Auspecs Plan v1 test-selector results (`tests`, `fallback`, `reason`)
// and summarizes run-level selector status cleanly at 270px sidebar width.
// All dynamic values are rendered as text nodes (never HTML).
import { el, icon } from './view.mjs'

export const MAX_VISIBLE_TESTS = 8

const HOME_PATH_RE = /(?:[A-Za-z]:)?(?:\/(?:Users|home)\/[^\s/'"`)\]]+(?:\/[^\s'"`)\]]*)?|~\/[^\s'"`)\]]*)/g
const SELECTOR_FAMILIES = new Set(['selector', 'auspecs', 'auspecs_selector', 'test_selection'])
const NON_SELECTOR_FAMILIES = new Set(['verification', 'bot_feedback', 'worktree_manifest'])
const FALLBACK_PREFIX_RE = /^([a-z][a-z0-9_]*)\s*:\s*(.*)$/s
const FALLBACK_CODE_RE = /^[a-z][a-z0-9_]*$/

// Plain-English explanations for all 21 Giraffe::Auspecs Plan v1 fallback codes
// (plus ToolSelection guard codes emitted when consuming selector outputs).
export const FALLBACK_REASONS = Object.freeze({
  audit_invalid: 'Auspecs audit file is missing, unreadable, invalid JSON, or has an empty checks inventory. Generate or fix the audit file and re-run.',
  audit_changed: 'The audit file in this checkout differs from the base commit. Commit audit updates on the base branch before narrowing.',
  audit_linked: 'The audit path contains a symbolic link. Pass the real, non-symlinked path to --config.',
  refs_unresolved: 'Git worktree, base, or candidate commit could not be resolved. Ensure the repository and refs are present locally.',
  candidate_stale: 'The candidate commit is not checked out at HEAD. Check out the candidate commit before running the selector.',
  node_overrides: 'Node environment variables can alter what tests load. Unset NODE_OPTIONS / NODE_PATH (only NODE_ENV and NODE_TEST_CONTEXT are allowed).',
  planner_unavailable: 'The auspecs command could not be found or started. Install auspecs (or legacy auspex) on PATH, or configure --planner.',
  planner_limit: 'The Auspecs planner timed out or exceeded its output limit. Check planner performance or raise --timeout.',
  planner_failed: 'The Auspecs planner exited with a non-zero status. Inspect planner stderr and re-run locally.',
  plan_malformed: 'The planner output was not a valid Plan v1 JSON object. Upgrade or verify the planner output format.',
  plan_unsupported: 'The planner returned an unsupported Plan version or mode. Upgrade the planner to emit Plan v1.',
  plan_full: 'The planner declined to narrow this run (for example, unmapped or high-risk changes).',
  base_mismatch: 'The plan was computed for a different base commit. Re-run selection against the current base commit.',
  candidate_mismatch: 'The plan was not pinned to the current candidate commit. Re-run selection against the HEAD commit.',
  inventory_mismatch: 'The plan checks did not match the audit inventory or contained duplicates. Regenerate the audit file.',
  selection_empty: 'The plan selected zero tests, so narrowing was skipped.',
  required_missing: 'The plan omitted one or more always-run checks from the audit. Update the planner or audit rules.',
  selection_too_large: 'Selected test paths exceeded the maximum limit (500), so narrowing was skipped.',
  selection_unsafe: 'A selected path was not a plain test file inside the worktree. Check path safety in the audit and planner.',
  invalid_request: 'The selector CLI received missing or invalid flags. Pass a valid --config path and supported options.',
  adapter_error: 'An unexpected error occurred in the selector adapter. Inspect the reason detail and re-run.',
  selection_invalid: 'The selector output failed validation, so narrowing was skipped.',
  selection_unavailable: 'The selector output was unavailable, so narrowing was skipped.',
  selection_stale: 'The selection was made for an earlier candidate commit. Re-run selection for the current commit.'
})

const DEFAULT_FALLBACK_EXPLANATION = 'Narrowing was skipped as a fail-safe.'

const isPlain = value => value != null && typeof value === 'object' && !Array.isArray(value)
const scrub = value => typeof value === 'string' ? value.replace(HOME_PATH_RE, '<local path>').trim() : ''

export function parseFallbackReason(reason, explicitCode = '') {
  const raw = scrub(reason)
  const trimmedCode = scrub(explicitCode)
  let code = ''
  let detail = ''

  if (trimmedCode) {
    code = trimmedCode
    detail = raw && raw !== trimmedCode ? raw : ''
  } else {
    const match = FALLBACK_PREFIX_RE.exec(raw)
    if (match) {
      code = match[1]
      detail = match[2].trim()
    } else if (raw && FALLBACK_CODE_RE.test(raw)) {
      code = raw
    } else {
      detail = raw
    }
  }

  const explanation = Object.hasOwn(FALLBACK_REASONS, code)
    ? FALLBACK_REASONS[code]
    : DEFAULT_FALLBACK_EXPLANATION
  return { code, detail, raw, explanation }
}

function normalizeTestRow(entry) {
  if (typeof entry === 'string') {
    const path = scrub(entry)
    return path ? { path, reason: '' } : null
  }
  if (!isPlain(entry)) return null
  const path = scrub(entry.path)
  if (!path) return null
  const reason = scrub(entry.reason)
  return { path, reason }
}

function matchesSelectorShape(obj, family = '') {
  if (!isPlain(obj)) return false
  if (typeof obj.fallback === 'boolean' && (Array.isArray(obj.tests) || (obj.fallback === true && typeof obj.reason === 'string'))) {
    return true
  }
  if (Array.isArray(obj.tests) && obj.tests.length === 0 && typeof obj.reason === 'string' && obj.reason.trim()) {
    return true
  }
  if (SELECTOR_FAMILIES.has(family) && (Array.isArray(obj.tests) || typeof obj.reason === 'string')) {
    return true
  }
  return false
}

function buildInfo(src, { wrapped = false, explicitCode = '', ranEmpty = false } = {}) {
  const rawTests = Array.isArray(src.tests) ? src.tests : []
  const tests = rawTests.map(normalizeTestRow).filter(Boolean)
  const reason = scrub(src.reason)
  const isFallback = src.fallback === true || tests.length === 0
  if (isFallback) {
    const parsed = parseFallbackReason(reason, explicitCode)
    return {
      kind: 'fallback',
      fallback: true,
      ranEmpty,
      tests: [],
      reason: parsed.raw,
      code: parsed.code,
      detail: parsed.detail,
      explanation: parsed.explanation,
      wrapped,
      handledKeys: ['tests', 'fallback', 'reason']
    }
  }
  return {
    kind: 'narrowed',
    fallback: false,
    ranEmpty,
    tests,
    reason,
    code: '',
    detail: '',
    explanation: '',
    wrapped,
    handledKeys: ['tests', 'fallback', 'reason']
  }
}

export function extractSelectorPayload(record) {
  if (!isPlain(record)) return null
  const family = typeof record.family === 'string' ? record.family.trim().toLowerCase() : ''
  if (NON_SELECTOR_FAMILIES.has(family)) return null
  const content = record.content
  if (!isPlain(content)) return null
  if (isPlain(content.outputs) && matchesSelectorShape(content.outputs, family)) {
    return buildInfo(content.outputs, { wrapped: true })
  }
  if (matchesSelectorShape(content, family)) {
    return buildInfo(content, { wrapped: false })
  }
  return null
}

function testItem(row) {
  const title = el('div', 'reader-item-title', el('code', '', row.path))
  return row.reason
    ? el('li', 'reader-item', title, el('p', 'reader-value muted', row.reason))
    : el('li', 'reader-item', title)
}

function narrowedView(info) {
  const count = info.tests.length
  const label = 'Selector · ' + count + (count === 1 ? ' test' : ' tests')
  const items = [
    el('div', 'meta', el('span', 'badge current', label), el('span', 'muted', 'Narrowed'))
  ]
  if (info.reason) {
    items.push(el('div', 'reader-field',
      el('span', 'reader-label', 'Selection'),
      el('p', 'reader-value', info.reason)))
  }
  const visible = info.tests.slice(0, MAX_VISIBLE_TESTS)
  const hidden = info.tests.slice(MAX_VISIBLE_TESTS)
  const listEl = el('ol', '', ...visible.map(testItem))
  const section = el('details', 'reader-section',
    el('summary', '', icon('arrow'), 'Selected tests', el('span', 'count', String(count))),
    listEl)
  if (hidden.length) {
    const more = el('details', 'reader-section',
      el('summary', '', icon('arrow'), '+' + hidden.length + ' more ' + (hidden.length === 1 ? 'test' : 'tests'),
        el('span', 'count', String(hidden.length))),
      el('ol', '', ...hidden.map(testItem)))
    section.append(more)
  }
  section.open = true
  items.push(section)
  return items
}

function fallbackView(info) {
  const header = el('div', 'meta', el('span', 'badge paused', 'Fallback · full suite'))
  if (info.code) header.append(el('code', 'init-chip', info.code))
  const card = el('div', 'reader-item')
  if (info.code) {
    card.append(el('div', 'reader-field',
      el('span', 'reader-label', 'Reason code'),
      el('code', 'reader-value', info.code)))
  }
  card.append(el('div', 'reader-field',
    el('span', 'reader-label', 'Why narrowing fell back'),
    el('p', 'reader-value', info.explanation)))
  if (info.detail) {
    card.append(el('div', 'reader-field',
      el('span', 'reader-label', 'Detail'),
      el('p', 'reader-value muted', info.detail)))
  } else if (!info.code && info.reason) {
    card.append(el('div', 'reader-field',
      el('span', 'reader-label', 'Reason'),
      el('p', 'reader-value muted', info.reason)))
  }
  return [header, card]
}

export function renderSelectorArtifact(info) {
  return info.kind === 'narrowed' ? narrowedView(info) : fallbackView(info)
}

function fromSelectionReport(selection) {
  if (!isPlain(selection)) return null
  const code = scrub(selection.reason_code)
  const selected = Array.isArray(selection.selected) ? selection.selected.map(normalizeTestRow).filter(Boolean) : []
  const ranEmpty = Array.isArray(selection.ran) && selection.ran.length === 0
  if (selection.status === 'fallback' || code) {
    return buildInfo({ tests: [], fallback: true, reason: selection.action || '' }, { explicitCode: code, ranEmpty })
  }
  if (selection.status === 'applied' && selected.length) {
    return buildInfo({ tests: selected, fallback: false, reason: selection.action || '' }, { ranEmpty })
  }
  return null
}

// Finds selector status on a run snapshot without changing non-selector runs.
export function extractRunSelector(run) {
  if (!isPlain(run)) return null
  const direct = extractSelectorPayload({ family: 'selector', content: run.selector })
  if (direct) return direct

  const nodes = Array.isArray(run.nodes) ? run.nodes : []
  for (const node of [...nodes].reverse()) {
    if (!isPlain(node)) continue
    const nodeDirect = extractSelectorPayload({ family: 'selector', content: node.selector })
    if (nodeDirect) return nodeDirect

    const artifacts = Array.isArray(node.artifacts) ? node.artifacts : []
    for (const artifact of [...artifacts].reverse()) {
      if (!isPlain(artifact)) continue
      const candidate = extractSelectorPayload(artifact)
      if (candidate) return candidate
      const inline = extractSelectorPayload({ family: artifact.family, content: artifact.outputs })
      if (inline) return inline
    }

    if (isPlain(node.report)) {
      const reportDirect = extractSelectorPayload({ family: 'tool_result', content: node.report })
      if (reportDirect) return reportDirect
      const reportSelection = fromSelectionReport(node.report.selection)
      if (reportSelection) return reportSelection
    }
  }
  return null
}

export function selectorSummaryPill(run) {
  const info = extractRunSelector(run)
  if (!info) return null
  const row = info.ranEmpty
    ? el('div', 'meta',
      el('span', 'badge failed', info.kind === 'narrowed' ? 'Selector · no tests ran' : 'Fallback · no tests ran'),
      info.code ? el('code', 'init-chip', info.code) : null)
    : info.kind === 'narrowed'
      ? el('div', 'meta',
        el('span', 'badge current', 'Selector · ' + info.tests.length + (info.tests.length === 1 ? ' test' : ' tests')),
        el('span', 'muted', 'Narrowed'))
      : el('div', 'meta',
        el('span', 'badge paused', 'Fallback · full suite'),
        info.code ? el('code', 'init-chip', info.code) : null)
  const tip = info.explanation || info.reason
  if (tip) row.title = tip
  return row
}
