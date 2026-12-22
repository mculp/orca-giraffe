import { button, el, icon, short } from './view.mjs'
import { evidenceState, names, sandiStatus, title } from './model.mjs'
import { extractSelectorPayload, renderSelectorArtifact } from './selector-view.mjs'

const labels = {
  ac_audit: 'Acceptance criteria', unmet_rulings: 'Unmet criteria', clauses: 'Acceptance criteria', missed: 'Additional criteria',
  spec_audit: 'Test audit', specs: 'Tests', mutation_proofs: 'Mutation checks',
  hydrated: 'Hydrated dependencies', setup_commands: 'Setup commands', repo_subdir: 'Package subdir', git_root: 'Git root',
  base_sha: 'Base commit', candidate_sha: 'Candidate', content_sha256: 'SHA-256',
  ui: 'UI change', is_draft: 'Draft', clause_id: 'Criterion', outcome_id: 'Outcome',
  settled_usd: 'Settled spend', reserved_usd: 'Reserved (held)', charged_usd: 'Charged', cost_usd: 'Cost', budget_usd: 'Budget',
  ref: 'Reference', sha: 'Commit', sha256: 'SHA-256', head_sha: 'Head commit', name_with_owner: 'Repository'
}

function text(value) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return value == null ? '—' : String(value)
}

// Small model calls cost fractions of a cent, so keep those visible.
const usd = value => '$' + value.toFixed(value && Math.abs(value) < 0.01 ? 4 : 2)

function field(key, value) {
  if (/_usd$/.test(key) && Number.isFinite(value)) value = usd(value)
  const code = /^(?:.*_)?sha(?:256)?$|^(?:ref|file|branch|path|repo_subdir)$/.test(key)
  return el('div', 'reader-field', el('span', 'reader-label', labels[key] || title(key)),
    el(code ? 'code' : 'p', 'reader-value', text(value)))
}

function checkRow(item, index, fallbackPrefix = 'Check ') {
  const headingText = item.label || (item.sandi ? 'Sandi ratchet' : fallbackPrefix + String(index + 1).padStart(2, '0'))
  const heading = el('div', 'reader-item-title', headingText)
  if (item.sandi) {
    const status = sandiStatus(item.sandi)
    heading.append(el('span', 'badge ' + (item.sandi.exit_code === 0 ? 'current' : 'failed'), status.verdict))
    const detail = [el('p', 'reader-value', status.headline)]
    if (status.detail) detail.push(el('p', 'reader-value muted', status.detail))
    return el('li', 'reader-item', heading, ...detail)
  }
  const ok = item.exit_code === 0
  const badgeText = ok ? 'Passed' : 'Failed (exit ' + text(item.exit_code) + ')'
  heading.append(el('span', 'badge ' + (ok ? 'current' : 'failed'), badgeText))
  return el('li', 'reader-item', heading, field('exit_code', item.exit_code))
}

function hydratedRow(item, index) {
  const path = item.path || ('Dependency ' + String(index + 1).padStart(2, '0'))
  const mode = typeof item.mode === 'string' && item.mode.trim() ? item.mode.trim().toLowerCase() : ''
  const modeText = mode === 'clone' ? 'CoW clone' : mode === 'symlink' ? 'Symlink' : mode ? title(mode) : 'Hydrated'
  const heading = el('div', 'reader-item-title', el('code', '', path),
    el('span', 'badge current', modeText))
  const { path: _path, mode: _mode, ...rest } = item
  return el('li', 'reader-item', heading, ...fields(rest, false, { path: '' }))
}

function mutationRow(item, index, ctx) {
  const ref = item.ref || ctx.specRefs?.[index] || ('Mutation ' + String(index + 1).padStart(2, '0'))
  const caught = item.exit_code !== 0
  const heading = el('div', 'reader-item-title', el('code', '', ref),
    el('span', 'badge ' + (caught ? 'current' : 'failed'), caught ? 'Mutation caught (pass)' : 'Mutation survived (fail)'))
  return el('li', 'reader-item', heading, field('exit_code', item.exit_code))
}

function row(item, index, key, ctx) {
  if (!item || typeof item !== 'object') return el('li', 'reader-item', text(item))
  if (key === 'checks' || key === 'setup_commands') return checkRow(item, index, key === 'setup_commands' ? 'Command ' : 'Check ')
  if (key === 'hydrated') return hydratedRow(item, index)
  if (key === 'mutation_proofs') return mutationRow(item, index, ctx)
  const { clause_id, outcome_id, id, verdict, severity, ...rest } = item
  const name = clause_id || outcome_id || id
  const result = verdict || severity
  const heading = el('div', 'reader-item-title', name || String(index + 1).padStart(2, '0'))
  if (result) {
    const tone = result === 'met' ? 'current' : ['unmet', 'blocking'].includes(result) ? 'failed' : 'muted'
    heading.append(el('span', 'badge ' + tone, title(result)))
  }
  const statement = clause_id && !rest.criterion && ctx.clauseStatements?.[clause_id]
  const extra = statement ? [field('statement', statement)] : []
  return el('li', 'reader-item', heading, ...extra, ...fields(rest, false, { ...ctx, path: '' }))
}

function totalFor(key, path, ctx) {
  const map = ctx.truncated || {}
  if (Number.isInteger(map[path])) return map[path]
  if (ctx.auditKeys?.has(key) && Number.isInteger(map['ac_audit.' + key])) return map['ac_audit.' + key]
  return null
}

function section(key, value, open, ctx) {
  const list = Array.isArray(value)
  const path = ctx.path ? ctx.path + '.' + key : key
  const full = list ? totalFor(key, path, ctx) : null
  const countText = list ? (full && full > value.length ? value.length + ' of ' + full : String(value.length)) : null
  const count = list ? el('span', 'count', countText) : null
  const summary = el('summary', '', icon('arrow'), labels[key] || title(key), count)
  const childCtx = { ...ctx, path }
  const contents = list ? el('ol', '', ...value.map((item, i) => row(item, i, key, childCtx))) :
    el('div', 'reader-object', ...fields(value, false, childCtx))
  const details = el('details', 'reader-section', summary, contents)
  details.open = open
  return details
}

// Only render the reader's filtered JSON as text. No HTML, Markdown, links or remote resources.
function fields(object, top = false, ctx = {}) {
  const simple = [], groups = []
  for (const [key, value] of Object.entries(object)) {
    if (value == null || (top && key === 'candidate_sha')) continue
    if (typeof value !== 'object') simple.push(field(key, value))
    else if (Object.keys(value).length) groups.push(section(key, value, top && (ctx.openAll || !groups.length), ctx))
  }
  return [...simple, ...groups]
}

function verification(record) {
  const { ac_audit, failures, reason, ...rest } = record.content
  const items = []
  if (Number.isInteger(failures)) {
    const outcome = failures === 0 ? ['current', 'check', 'Verification passed'] : ['failed', 'close', 'Verification failed']
    items.push(el('div', 'reader-outcome ' + outcome[0], icon(outcome[1]), outcome[2]))
  }
  if (reason) {
    const criteria = reason.match(/^ac_audit found unmet criteria: (.+)$/)
    items.push(criteria ? field('unmet_criteria', criteria[1].split('; ').join(', ')) : field('reason', reason))
  }
  // Keep unmet criteria from both regular and additional rulings open at the top. JSON retains the recorded arrays.
  const audit = { ...ac_audit }
  const isUnmet = ruling => ruling?.verdict === 'unmet'
  const clauses = Array.isArray(audit.clauses) ? audit.clauses : []
  const missed = Array.isArray(audit.missed) ? audit.missed : []
  const unmet = [...clauses.filter(isUnmet), ...missed.filter(isUnmet)]
  if (unmet.length) {
    audit.clauses = clauses.filter(ruling => !isUnmet(ruling))
    audit.missed = missed.filter(ruling => !isUnmet(ruling))
  }
  const ordered = unmet.length ? { unmet_rulings: unmet, ...audit, ...rest } : { ...audit, ...rest }
  const specRefs = Array.isArray(rest.spec_audit?.specs) ? rest.spec_audit.specs.map(s => s?.ref || null) : []
  const ctx = {
    path: '',
    truncated: record.truncated || {},
    clauseStatements: record.clause_statements || {},
    specRefs,
    auditKeys: new Set(Object.keys(audit))
  }
  return [...items, ...fields(ordered, true, ctx)]
}

const HOME_PATH_RE = /(?:[A-Za-z]:)?(?:\/(?:Users|home)\/[^\s/'"`)\]]+(?:\/[^\s'"`)\]]*)?|~\/[^\s'"`)\]]*)/g

function scrubText(value) {
  return typeof value === 'string' ? value.replace(HOME_PATH_RE, '<local path>').trim() : ''
}

function uniqueLines(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value]
  const seen = new Set()
  return list.map(scrubText).filter(t => t && !seen.has(t) && seen.add(t))
}

const isPlain = value => value != null && typeof value === 'object' && !Array.isArray(value)

function isToolResult(record) {
  if (record.family === 'tool_result' || record.family === 'tool_output') return true
  if (record.family === 'verification' || record.family === 'bot_feedback') return false
  const content = record.content
  return isPlain(content) && (typeof content.pass === 'boolean' || (isPlain(content.outputs) && typeof content.outputs.pass === 'boolean'))
}

function omitKeys(object, keys, wrapped, skipKeys) {
  const rest = {}
  for (const [key, value] of Object.entries(object)) {
    if (key === 'outputs' && wrapped) {
      const extra = Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k) && !skipKeys.includes(k)))
      if (Object.keys(extra).length) rest.outputs = extra
    } else if (!keys.includes(key) && (wrapped || !skipKeys.includes(key))) {
      rest[key] = value
    }
  }
  return rest
}

function toolResult(record, ctx, selector = null) {
  const content = isPlain(record.content) ? record.content : {}
  const wrapped = isPlain(content.outputs)
  const handled = ['pass', 'summary', 'errors', 'warnings']
  const pick = key => wrapped && key in content.outputs ? content.outputs[key] : content[key]
  const pass = pick('pass')
  const items = []
  if (typeof pass === 'boolean') {
    items.push(pass ? el('div', 'reader-outcome current', icon('check'), 'Tool check passed') :
      el('div', 'reader-outcome failed', icon('close'), 'Tool check failed'))
  }
  const summary = scrubText(pick('summary'))
  if (summary) items.push(field('summary', summary))
  if (selector) items.push(...renderSelectorArtifact(selector))
  const errors = uniqueLines(pick('errors'))
  if (errors.length) {
    const details = el('details', 'reader-section',
      el('summary', '', icon('arrow'), 'Errors', el('span', 'count', String(errors.length))),
      el('ul', '', ...errors.map(line => el('li', 'reader-item', line))))
    details.open = true
    items.push(details)
  }
  const warnings = uniqueLines(pick('warnings'))
  if (warnings.length) {
    items.push(el('div', 'notice', el('ul', 'doctor-checks', ...warnings.map(line =>
      el('li', 'doctor-check warn', icon('alert'), el('div', 'doctor-check-body', line))))))
  }
  const rest = omitKeys(content, handled, selector ? selector.wrapped : wrapped, selector ? selector.handledKeys : [])
  return [...items, ...fields(rest, true, ctx)]
}

function scrubDeep(value) {
  if (typeof value === 'string') return value.replace(HOME_PATH_RE, '<local path>')
  if (Array.isArray(value)) return value.map(scrubDeep)
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v)]))
  return value
}

const firstText = (...values) => values.map(v => typeof v === 'string' ? v.trim() : '').find(Boolean) || ''

function botWarningLines(content) {
  const lines = []
  const warnings = Array.isArray(content.bot_feedback_warnings) ? content.bot_feedback_warnings : []
  for (const item of warnings) {
    lines.push(typeof item === 'string' ? item :
      isPlain(item) ? firstText(item.summary, item.message, item.detail, item.reviewer) : '')
  }
  const timed = Array.isArray(content.timed_out_bot_reviewers) ? content.timed_out_bot_reviewers : []
  for (const item of timed) {
    const name = typeof item === 'string' ? item.trim() : isPlain(item) ? firstText(item.name, item.reviewer) : ''
    if (name) lines.push('Bot reviewer timed out: ' + name)
  }
  return uniqueLines(lines.filter(line => typeof line === 'string' && line.trim()))
}

function botSection(key, list, tone, stateKey, ctx) {
  const rows = list.filter(isPlain)
  if (!rows.length) return null
  const items = rows.map(item => {
    const { feedback_id, kind, [stateKey]: state, ...rest } = scrubDeep(item)
    const heading = el('div', 'reader-item-title', text(feedback_id))
    if (typeof kind === 'string' && kind) heading.append(el('span', 'muted', kind))
    if (typeof state === 'string' && state) heading.append(el('span', 'badge ' + tone(state), title(state)))
    return el('li', 'reader-item', heading, ...fields(rest, false, { ...ctx, path: '' }))
  })
  const details = el('details', 'reader-section',
    el('summary', '', icon('arrow'), title(key), el('span', 'count', String(items.length))),
    el('ol', '', ...items))
  details.open = true
  return details
}

function botFeedback(record, ctx) {
  const content = isPlain(record.content) ? record.content : {}
  const { overall, bot_feedback_warnings, timed_out_bot_reviewers, feedback, ledger, ...rest } = content
  const items = []
  const status = typeof overall === 'string' ? overall.trim() : ''
  if (status === 'clean') items.push(el('div', 'reader-outcome current', icon('check'), 'Bot review clean'))
  else if (status === 'findings') items.push(el('div', 'reader-outcome failed', icon('close'), 'Bot review found issues'))
  else if (status) items.push(el('div', 'reader-outcome muted', title(scrubText(status))))
  const lines = botWarningLines(content)
  if (lines.length) {
    items.push(el('div', 'notice', el('ul', 'doctor-checks', ...lines.map(line =>
      el('li', 'doctor-check warn', icon('alert'), el('div', 'doctor-check-body', line))))))
  }
  const feedbackTone = s => s === 'resolved' ? 'current' : s === 'unresolved' ? 'failed' : 'muted'
  const ledgerTone = s => s === 'finding' ? 'failed' : s === 'resolved' ? 'current' : 'muted'
  if (Array.isArray(feedback)) items.push(botSection('feedback', feedback, feedbackTone, 'resolution_state', ctx))
  if (Array.isArray(ledger)) items.push(botSection('ledger', ledger, ledgerTone, 'decision', ctx))
  return [...items.filter(Boolean), ...fields(scrubDeep(rest), true, ctx)]
}

function selectorResult(record, ctx, selector) {
  const content = isPlain(record.content) ? record.content : {}
  const rest = omitKeys(content, [], selector.wrapped, selector.handledKeys)
  return [...renderSelectorArtifact(selector), ...fields(scrubDeep(rest), true, ctx)]
}

export function readable(record) {
  const ctx = { path: '', truncated: record.truncated || {}, clauseStatements: record.clause_statements || {}, openAll: record.family === 'worktree_manifest' }
  const selector = record.family === 'verification' || record.family === 'bot_feedback' ? null : extractSelectorPayload(record)
  const items = record.family === 'verification' ? verification(record) :
    record.family === 'bot_feedback' ? botFeedback(record, ctx) :
    isToolResult(record) ? toolResult(record, ctx, selector) :
    selector ? selectorResult(record, ctx, selector) : fields(record.content, true, ctx)
  return el('div', 'reader-fields', ...(items.length ? items : [el('p', 'hint', 'No further details recorded.')]))
}

export function display(root, record) {
  const json = button('reader-format', 'json', '', 'JSON')
  const formatted = button('reader-format', 'read', '', 'Read')
  const mode = el('div', 'reader-modes', formatted, json)
  const copy = button('reader-copy', 'copy-json', '', icon('copy'), 'Copy JSON')
  const size = record.content_bytes
  const unit = size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KB'
  const bar = el('div', 'reader-tools between', mode, copy, el('span', 'muted', unit + ' source'))
  const page = el('div', 'reader-page')
  const show = raw => {
    formatted.setAttribute('aria-pressed', String(!raw))
    json.setAttribute('aria-pressed', String(raw))
    page.replaceChildren(raw ? el('pre', '', JSON.stringify(record.content, null, 2)) : readable(record))
  }
  copy.onclick = async () => {
    const reset = () => {
      const timer = setTimeout(() => copy.replaceChildren(icon('copy'), 'Copy JSON'), 1500)
      timer?.unref?.()
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(record.content, null, 2))
      copy.replaceChildren(icon('check'), 'Copied')
      reset()
    } catch {
      copy.replaceChildren(icon('close'), 'Copy failed')
      reset()
    }
  }
  formatted.onclick = () => show(false)
  json.onclick = () => show(true)
  show(false)
  root.replaceChildren(bar)
  if (record.limited) root.append(el('p', 'reader-note', 'Some fields are hidden for privacy or length.'))
  root.append(page)
}

export function openArtifact(host, run, node, item, onClose) {
  const attempt = node.attempts.find(a => a.attempt_id === item.attempt_id)
  const context = [run.ticket.id, node.name || title(node.id), attempt && 'Attempt ' + attempt.iteration].filter(Boolean)
  const status = evidenceState(item, run.candidate_sha)
  const close = button('reader-close', 'close', '', icon('back'), 'Back')
  const header = el('div', 'reader-top between', close, el('span', 'badge ' + status, names[status] || title(status)))
  const name = el('h1', '', title(item.family))
  name.id = 'artifact-heading'
  const info = el('div', 'meta', icon('file'), context.join(' · '))
  if (item.candidate_sha) info.append(icon('commit'), el('code', '', short(item.candidate_sha)))
  const contents = el('div', 'reader-contents')
  const dialog = el('dialog', 'artifact-reader', header, el('div', 'reader-intro', name, info), contents)
  dialog.setAttribute('aria-labelledby', name.id)
  document.body.append(dialog)
  const controller = new AbortController()
  function dismiss() {
    if (controller.signal.aborted) return
    controller.abort()
    dialog.close()
    dialog.remove()
    onClose()
  }
  close.onclick = dismiss
  dialog.addEventListener('close', dismiss, { once: true })
  dialog.showModal()

  async function read() {
    const notice = el('p', 'hint', 'Reading artifact…')
    notice.setAttribute('role', 'status')
    contents.replaceChildren(notice)
    try {
      const data = await host.request('runs.artifact', { id: run.run_id, artifact_id: item.artifact_id },
        { signal: controller.signal, timeoutMs: 15000 })
      if (!dialog.open) return
      if (data.error) return failed(data.error)
      if (data.run_id !== run.run_id || data.artifact_id !== item.artifact_id ||
          data.family !== item.family || data.content_sha256 !== item.content_sha256) {
        return failed('The artifact no longer matches this run. Go back and refresh.')
      }
      display(contents, data)
    } catch {
      if (dialog.open) failed('Could not reach the Giraffe reader.')
    }
  }

  function failed(message) {
    const hint = el('p', 'hint', message)
    hint.setAttribute('role', 'alert')
    const retry = button('compact', 'retry', '', icon('refresh'), 'Try again')
    retry.onclick = read
    contents.replaceChildren(hint, retry)
  }

  void read()
  return { close: dismiss }
}
