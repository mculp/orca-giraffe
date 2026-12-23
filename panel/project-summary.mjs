// Compact summary of a Project Prototype or Project Stack run. Everything from the
// run becomes a text node, and nothing here can launch or resume a run.
import { button, el, icon, HOME_PATH_RE } from './view.mjs'
import { names, title } from './model.mjs'
import { attentionItems, attentionText, itemsUnder } from './project-model.mjs'

const PRESETS = { 'giraffe-project-prototype': 'prototype', 'giraffe-project-stack': 'stack' }
const MODES = ['prototype', 'stack']
const LAUNCH_FAILED = /^child launch failed(?::\s*)?/

const string = value => typeof value === 'string' ? value.trim() : ''
const scrub = value => string(value).replace(HOME_PATH_RE, '<local path>')
const isMap = value => value != null && typeof value === 'object' && !Array.isArray(value)
const nonNegInt = value => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

export function projectChildCounts(row, catalogRows = null) {
  const total = nonNegInt(row?.children_total) ?? nonNegInt(row?.child_count) ??
    (Array.isArray(row?.children) ? row.children.length : null)
  let delivered = nonNegInt(row?.children_delivered) ?? nonNegInt(row?.delivered_count)
  if (delivered === null && Array.isArray(row?.children)) {
    const deliveredIds = new Set(
      (Array.isArray(catalogRows) ? catalogRows : [])
        .filter(item => item?.status === 'delivered')
        .map(item => item.run_id)
    )
    delivered = row.children.filter(child =>
      child?.run_state !== 'not_started' &&
      (deliveredIds.has(child?.child_run_id) || child?.run_state === 'delivered')
    ).length
  }
  return { total, delivered: delivered ?? 0 }
}

export function projectLaunchErrorCount(row) {
  const explicit = nonNegInt(row?.child_launch_errors_count) ?? nonNegInt(row?.child_launch_error_count)
  if (explicit !== null) return explicit
  if (Array.isArray(row?.child_launch_errors)) return row.child_launch_errors.length
  if (isMap(row?.child_launch_errors)) return Object.keys(row.child_launch_errors).length
  return 0
}

export function projectMode(run) {
  if (run?.kind === 'milestone') return null
  const declared = [run?.project_mode, run?.workflow?.project_mode, PRESETS[run?.workflow?.id]].find(mode => MODES.includes(mode))
  if (declared) return declared
  // A copy of the prototype preset has its own ID but keeps the single "project" child.
  const children = run?.children || []
  return run?.kind === 'project' && children.length === 1 && children[0].node === 'project' ? 'prototype' : null
}

// Launch errors by child node, from the run's own map or its needs-attention items.
// Errors that match no row are kept under an empty key.
export function launchErrors(run) {
  const errors = new Map()
  const add = (node, message) => {
    const list = errors.get(node) || []
    if (!list.includes(message)) errors.set(node, [...list, message])
  }
  const rows = run.children || []
  if (isMap(run.child_launch_errors)) {
    for (const [node, message] of Object.entries(run.child_launch_errors)) {
      if (scrub(message)) add(rows.some(row => row.node === node) ? node : '', scrub(message))
    }
  }
  for (const item of attentionItems(run)) {
    const reason = string(item.reason)
    // Only this run's own launches; a nested project's errors are on its own page.
    if (!LAUNCH_FAILED.test(reason) || (item.target?.run_ids?.length ?? 1) > 1) continue
    const row = rows.find(child => child.child_run_id === item.run_id)
    const node = row?.node || ''
    if (!errors.has(node)) add(node, scrub(reason.replace(LAUNCH_FAILED, '')) || 'Child launch failed')
  }
  return errors
}

const pullUrl = value => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(string(value)) ? string(value) : ''

// The recorded base wins. Otherwise a started stack issue sits on the issue launched before it.
function baseText(row, previous, mode) {
  if (string(row.pr_base)) return '→ ' + string(row.pr_base)
  if (mode === 'stack' && previous && row.child_run_id) return 'Stacked on ' + previous.node
  return ''
}

// The rollup lists unlaunched tickets by ID. Put them in the order the stack launches them:
// the first one with no unlaunched blocker, as named in its waiting_on text.
export function stackOrder(rows) {
  const ordered = rows.filter(row => row.child_run_id)
  let pending = rows.filter(row => !row.child_run_id)
  const blockers = row => [...string(row.waiting_on).matchAll(/(?:^|, )([^\s,]+) \(requires [^)]*\)/g)].map(m => m[1])
  while (pending.length) {
    const waiting = new Set(pending.map(row => row.node))
    const next = pending.find(row => !blockers(row).some(id => waiting.has(id))) || pending[0]
    ordered.push(next)
    pending = pending.filter(row => row !== next)
  }
  return ordered
}

const pill = status => el('span', 'badge ' + status, names[status] || title(status))

function alertBox(tone, heading, messages) {
  const box = el('div', 'notice ' + tone, el('strong', '', heading), ...messages.map(text => el('p', 'reason', text)))
  box.setAttribute('role', 'alert')
  return box
}

function childRow(run, row, { previous, mode, errors }) {
  const status = row.run_state === 'parked' ? 'stopped' : row.run_state || 'not_started'
  const name = mode === 'prototype' && row.node === 'project' ? 'All tickets' : row.node
  const base = baseText(row, previous, mode)
  const url = pullUrl(row.pr_url)
  const box = el('div', 'child', el('div', 'child-row',
    el('span', 'child-name', el('code', '', name), row.title && row.title !== row.node ? ' · ' + row.title : null),
    status === 'stopped' ? el('span', 'badge stopped', icon('alert'), 'Stopped') : pill(status)))
  const detail = el('div', 'child-detail',
    base ? el('p', 'muted pr-base', base) : null,
    row.child_run_id ? el('p', 'muted', 'Run ', el('code', '', String(row.child_run_id))) : null,
    url ? el('p', 'muted', 'PR ', el('code', '', url)) : null,
    row.waiting_on ? el('p', 'reason', 'Waiting on ' + scrub(row.waiting_on)) : null)
  if (errors) detail.append(alertBox('failed', 'Launch failed', errors))
  for (const { item, index } of itemsUnder(run, row.child_run_id)) {
    // The launch error above already says this.
    if (LAUNCH_FAILED.test(string(item.reason))) continue
    detail.append(el('div', 'attention-item', el('p', 'reason', scrub(item.reason)),
      button('compact jump', 'jump', String(index), 'Go to ' + (item.kind === 'approval' ? 'approval gate' : 'it'), icon('next'))))
  }
  if (row.child_run_id) detail.append(button('compact open-child', 'open-child', row.node, 'Open ' + (row.kind || 'run'), icon('next')))
  box.append(detail)
  box.dataset.node = row.node
  return box
}

// Returns null for a run that is not a project preset, so the usual child list is shown.
export function projectSummaryView(run) {
  const mode = projectMode(run)
  if (!mode) return null
  const rows = mode === 'stack' ? stackOrder(run.children || []) : run.children || []
  const count = rows.length
  const badgeText = mode === 'prototype' ? 'Prototype · 1 PR' : 'Stack' + (count ? ' · ' + count + (count === 1 ? ' PR' : ' PRs') : '')
  const root = el('section', 'children project-summary',
    el('div', 'between', el('span', 'badge active project-mode', badgeText), pill(run.status)))
  const errors = launchErrors(run)
  const attention = attentionText(attentionItems(run))
  if (attention.length) {
    root.append(el('div', 'notice warning attention', el('strong', '', 'Needs attention'), ...attention.map(text => el('p', 'reason', text))))
  }
  if (errors.has('')) root.append(alertBox('failed', 'Child launch errors', errors.get('')))
  if (run.drift?.drifted) {
    root.append(el('div', 'notice drift', el('strong', '', 'Linear changed since launch'),
      el('p', 'muted', 'This project keeps running the graph you reviewed. Nothing was changed.'),
      ...(run.drift.summary || []).map(text => el('p', 'reason', text))))
  }
  if (!count) root.append(el('p', 'hint', 'No children recorded yet.'))
  rows.forEach((row, index) => root.append(childRow(run, row, { previous: rows[index - 1], mode, errors: errors.get(row.node) })))
  return root
}

// Compact project badge for the sidebar run list (accepts enriched Observer::Catalog
// fields, bin/giraffe runs hierarchy fields, and full project snapshots).
export function projectRowBadge(row, catalogRows = null) {
  if (row?.kind !== 'project') return null
  const mode = projectMode(row)
  const name = mode === 'prototype' ? 'Prototype' : mode === 'stack' ? 'Stack' : 'Project'
  const { total, delivered } = projectChildCounts(row, catalogRows)
  const label = total !== null ? `${name} · ${delivered}/${total}` : name
  const node = el('span', 'badge active project-mode', label)
  const errors = projectLaunchErrorCount(row)
  const tipParts = [total !== null ? `${name} · ${delivered}/${total} delivered` : name]
  if (errors) tipParts.push(`${errors} launch ${errors === 1 ? 'error' : 'errors'}`)
  node.title = tipParts.join(' · ')
  return node
}
