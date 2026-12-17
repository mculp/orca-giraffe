export const names = {
  planned: 'Plan ready', verified: 'Verified',
  waiting_for_answers: 'Needs input', draft_pr: 'Draft PR', active: 'Running', runnable: 'Ready',
  completed: 'Passed', blocked: 'Blocked', paused: 'Paused', cancelled: 'Cancelled', retired: 'Retired',
  running: 'Running', queued: 'Queued', failed: 'Failed', current: 'Current', invalidated: 'Invalidated',
  mismatch: 'Mismatch', missing: 'Missing', unavailable: 'Not stored here', sqlite: 'SQLite',
  superseded: 'Superseded', previous: 'Earlier commit', done: 'Done', delivered: 'Delivered', skipped: 'Skipped',
  changes_requested: 'Changes requested', ChangesRequested: 'Changes requested'
}

export function title(value) {
  return String(value).replace(/[_-]/g, ' ').toLowerCase().replace(/^./, letter => letter.toUpperCase())
    .replace(/^Ci /, 'CI ').replace(/ pr$/, ' PR')
}

export function evidenceState(artifact, candidate) {
  if (artifact.status !== 'current') return artifact.status
  return artifact.stale || (artifact.candidate_sha && artifact.candidate_sha !== candidate) ? 'previous' : 'current'
}

export function buildRoundText({ review, review_limit, fixes } = {}) {
  if (!Number.isInteger(review)) return ''
  const progress = 'Review ' + review + (Number.isInteger(review_limit) ? '/' + review_limit : '')
  return progress + (Number.isInteger(fixes) ? ` · ${fixes} ${fixes === 1 ? 'fix' : 'fixes'}` : '')
}

export function usageText(usage) {
  if (!usage || !Number.isFinite(Number(usage.cost_usd))) return ''
  const cost = '$' + Number(usage.cost_usd).toFixed(2)
  const turns = Number.isInteger(usage.turns) ? usage.turns : 0
  return turns > 0 ? `${cost} · ${turns} ${turns === 1 ? 'turn' : 'turns'}` : cost
}

function formatElapsed(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  if (total < 60) return total + 's'
  const mins = Math.floor(total / 60)
  const secs = total % 60
  if (mins < 60) return secs ? `${mins}m ${secs}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

// Only an attempt the core marks active, in a run that is running, counts up to now.
export const executing = (attempt, run) => attempt?.active === true && run?.status === 'running'

// Each attempt's time comes from its own recorded start and end. A missing time is reported, never filled in.
export function attemptTime(attempt, run, now) {
  const start = Date.parse(attempt?.started_at ?? ''), end = Date.parse(attempt?.finished_at ?? '')
  if (Number.isFinite(start) && Number.isFinite(end)) return { text: formatElapsed((end - start) / 1000), live: false }
  if (!Number.isFinite(start)) return { text: 'Time unknown · no start recorded', live: false, unknown: true }
  if (executing(attempt, run)) return { text: elapsedSince(start, now), live: true, start }
  return { text: 'Time unknown · no end recorded', live: false, unknown: true }
}

export const elapsedSince = (start, now) => formatElapsed(Math.floor((now - start) / 1000))

// What the core recorded about an attempt's model calls. `now` is the models executing right now, shown only while the
// attempt executes in a running run; `history` is every call in dispatch order. Nothing recorded means no label.
export function attemptModels(attempt, run) {
  const named = rows => (Array.isArray(rows) ? rows : []).map(row => typeof row === 'string' ? { model: row } : row)
    .filter(row => typeof row?.model === 'string' && row.model.trim())
  return {
    now: executing(attempt, run) ? named(attempt.active_models).map(row => row.model.trim()) : [],
    history: named(attempt?.model_history).map(row => ({ model: row.model.trim(), state: typeof row.state === 'string' ? row.state : '' }))
  }
}

export function ciProgressText(progress) {
  if (!progress || !Number.isInteger(progress.polls)) return ''
  const poll = progress.max_polls ? `Poll ${progress.polls}/${progress.max_polls}` : `Poll ${progress.polls}`
  const counts = `${progress.passed ?? 0} passed, ${progress.pending ?? 0} pending, ${progress.failed ?? 0} failed`
  return Number.isFinite(Number(progress.elapsed_seconds))
    ? `${poll} · ${counts} · ${formatElapsed(progress.elapsed_seconds)}`
    : `${poll} · ${counts}`
}

export function cliCommandFor(run) {
  if (!run?.run_id) return ''
  const target = `${run.run_id} --config giraffe.json`
  if (!run.inspection?.read_only) {
    if (run.actions?.includes('resume')) return `bin/giraffe resume ${target}`
    if (run.actions?.includes('promote')) return `bin/giraffe promote ${target}`
  }
  return `bin/giraffe status ${target}`
}

export function sandiStatus(report) {
  const raw = report.raw_offenses
  const baseline = report.baseline_limit
  const rule4 = report.rule4_files
  const headline = Number.isInteger(raw) ?
    `Sandi · ${raw} raw ${raw === 1 ? 'offense' : 'offenses'} · ${Number.isInteger(baseline) ? 'baseline ' + baseline : 'baseline unavailable'} · target 0` :
    'Sandi · Raw counts unavailable'
  let verdict = report.exit_code === 0 ? 'Ratchet passed' : report.exit_code === 1 ? 'Ratchet failed' : 'Check exit ' + report.exit_code
  if (report.exit_code === 0 && (typeof report.ratchet_active === 'boolean' || Number.isInteger(report.delta_vs_base))) {
    const delta = Number.isInteger(report.delta_vs_base) ? (report.delta_vs_base > 0 ? '+' + report.delta_vs_base : String(report.delta_vs_base)) + ' vs baseline' : null
    const mode = report.ratchet_active ? 'ratchet active' : '0 target met'
    const tighten = report.tighten_available ? '; baseline can tighten' : ''
    verdict = `Ratchet passed (${[delta, mode].filter(Boolean).join('; ')}${tighten})`
  }
  return {
    headline,
    detail: Number.isInteger(rule4) ? `Rule 4 · ${rule4} ${rule4 === 1 ? 'file' : 'files'} over limit · target 0` : '',
    verdict
  }
}

// Only link the recorded draft for this candidate. Never open a URL from
// a ticket, the event stream or an artifact body.
export function draftFor(run) {
  const record = run.publication
  if (!record || record.head_sha !== run.candidate_sha || !/^[0-9a-f]{40}$/i.test(record.head_sha)) return
  if (!run.nodes.some(node => node.id === 'PUBLISH' && node.status === 'completed')) return
  const { repository, number } = record
  if (typeof repository !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(repository)) return
  if (!Number.isSafeInteger(number) || number < 1) return
  const url = record.github_com === true ? 'https://github.com/' + repository + '/pull/' + number : null
  return { label: repository + '#' + number, url }
}

export function describe(event, publication) {
  switch (event.e) {
    case 'run_start': return 'Run started'
    case 'node':
      if (event.phase === 'partial' && event.note) return title(event.node) + ' · ' + event.note
      return title(event.node) + ' ' + ({ start: 'started', partial: 'checkpointed', done: 'closed' }[event.phase] || event.phase)
    case 'edge': return title(event.from) + ' → ' + title(event.to)
    case 'publish':
      if (publication && event.pr === publication.number && event.candidate_sha === publication.head_sha) {
        return 'Draft PR #' + event.pr + ' published'
      }
      return 'Publication unconfirmed'
    case 'outcome': return title(event.kind) + (event.pass ? ' passed' : ' failed')
    case 'done': return 'Run completed'
    default: return [event.node && title(event.node), title(event.e)].filter(Boolean).join(' · ')
  }
}

const gateKinds = { approval: 'Approval', question: 'Question', review: 'Review', check: 'Check', tool: 'Tool' }

const fallbacks = {
  selection_empty: 'The selector chose no tests',
  selection_invalid: 'The selector result was invalid',
  selection_unavailable: 'The selector was unavailable',
  selection_stale: 'The selection was made for an earlier candidate'
}

function commandText(value) {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? value.filter(part => typeof part === 'string').join(' ') : ''
}

function countText(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).map(([key, item]) => key + ' ' + String(item)).join(', ')
  }
  return String(value)
}

// What a reviewer reads for one tool node: only whitelisted report fields, as plain text rows.
// A fallback is never shown as plain success, and a run count is never silently zero.
export function toolReport(node) {
  const report = node?.report
  if (!report || typeof report !== 'object') return null
  const text = value => (typeof value === 'string' ? value : '')
  const selection = report.selection || null
  const selected = (selection?.selected || []).map(row => ({ path: text(row.path), reason: text(row.reason) || 'No reason given' }))
  const ran = Array.isArray(selection?.ran) ? selection.ran.filter(item => typeof item === 'string') : []
  const code = text(selection?.reason_code || report.reason_code)
  return {
    tool: text(report.tool || node.tool), version: text(report.tool_version),
    inputs: Object.entries(report.resolved_inputs || {}).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : String(value)]),
    warnings: (Array.isArray(report.warnings) ? report.warnings : []).filter(item => typeof item === 'string'),
    selected, ran, ranNote: selection && !ran.length ? 'No tests ran. This is not a pass.' : '',
    fallback: code ? { code, label: fallbacks[code] || code.replaceAll('_', ' '), action: text(selection?.action) || 'The step stopped' } : null,
    required: (report.required_checks || []).map(row => {
      const label = text(row.label) || commandText(row.command)
      return { label, command: label, ok: row.exit_code === 0 }
    }),
    evidence: report.evidence ? {
      counts: Object.entries(report.evidence.counts || {}).map(([name, value]) => [name, countText(value)]),
      regressed: (report.evidence.regressed || []).filter(item => typeof item === 'string'),
      excerpt: text(report.evidence.excerpt)
    } : null,
    repair: text(report.repair) || (report.evidence ? 'Fix the regressed files, then recheck on the changed candidate. The tool runs again on every new candidate.' : '')
  }
}
// Why an attempt passed or blocked. Anything but an explicit "met" counts as unmet, and an attempt with no
// requirements, or any unmet one, is blocked: missing or invalid output is never shown as a pass.
export function requirementsView(attempt) {
  const list = attempt?.requirements
  if (!Array.isArray(list) || !list.length) return null
  const rows = list.filter(row => row && typeof row === 'object').map(row => ({
    name: typeof row.requirement === 'string' ? row.requirement : 'Unnamed requirement',
    met: row.status === 'met', reason: typeof row.reason === 'string' ? row.reason : ''
  }))
  return { outcome: rows.length && rows.every(row => row.met) ? 'passed' : 'blocked', rows }
}
const passedResults = ['passed', 'pass', 'completed', 'success', 'succeeded']
const failedResults = ['failed', 'fail', 'failure', 'rejected', 'error']

// Returns { ms, sub } or null. sub holds digits beyond milliseconds (0..999999).
function instant(value) {
  if (typeof value === 'number') return Number.isFinite(new Date(value).getTime()) ? { ms: value, sub: 0 } : null
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  const digits = /:\d{2}\.(\d+)/.exec(value)?.[1] || ''
  return { ms, sub: Number(digits.slice(3, 9).padEnd(6, '0')) }
}

const compareInstants = (a, b) => a.ms - b.ms || a.sub - b.sub

function outcome(kind, attempt, approved) {
  const state = String(attempt.state ?? '').toLowerCase()
  const result = String(attempt.result ?? '').toLowerCase()
  if (approved) return 'Approved'
  if (state === 'superseded') return 'Superseded'
  if (state === 'changes_requested' || result === 'changesrequested' || result === 'changes_requested') return 'Changes requested'
  if (state === 'failed' || failedResults.includes(result)) return 'Failed'
  if (['paused', 'waiting_for_answers', 'cancelled'].includes(state)) return names[state]
  if (kind === 'question' && state === 'completed') return 'Answered'
  if (kind === 'approval') return state === 'completed' ? 'Completed' : 'Pending'
  if (passedResults.includes(result) || ['completed', 'passed'].includes(state)) return 'Passed'
  if (['running', 'active', 'started'].includes(state)) return 'Running'
  return 'Pending'
}

// Pure. Core events pass through unchanged. Gate entries are built only from
// whitelisted attempt fields, never from prompts, answers, outputs or commands.
export function timeline(run) {
  const events = run.events || []
  const steps = run.steps || []
  const dated = []
  const undated = []
  ;(run.nodes || []).forEach((node, position) => {
    if (!node || !Object.hasOwn(gateKinds, node.kind)) return
    const listed = steps.indexOf(node.id)
    const order = listed >= 0 ? listed : steps.length + position
    const name = node.name || title(node.id)
    const attempts = node.attempts || []
    attempts.forEach((attempt, index) => {
      const number = Number.isFinite(attempt.iteration) ? attempt.iteration : index + 1
      const start = instant(attempt.started_at), finish = instant(attempt.finished_at)
      const decided = node.kind === 'approval' && instant(attempt.approved_at)
      const result = outcome(node.kind, attempt, Boolean(decided))
      const actor = node.kind === 'approval' && typeof attempt.actor === 'string' && attempt.actor.trim() ? attempt.actor.trim() : undefined
      const note = node.kind === 'approval' && typeof attempt.note === 'string' && attempt.note.trim() ? attempt.note.trim() : undefined
      const base = {
        gate: true, node: name, kind: node.kind, kindLabel: gateKinds[node.kind],
        attempt: 'Attempt ' + number, superseded: attempt.state === 'superseded',
        outcome: result, ...(actor ? { actor } : {}), ...(note ? { note } : {})
      }
      const rank = { number, index, order }
      const rows = []
      if (start) rows.push({ moment: 'Started', time: start, finish: 0 })
      if (decided) rows.push({ moment: 'Approved', time: decided, finish: 1 })
      else if (finish) rows.push({ moment: result === 'Changes requested' ? 'Changes requested' : 'Finished', time: finish, finish: 1 })
      if (!rows.length) return undated.push({ ...base, ...rank })
      for (const row of rows) {
        dated.push({ at: row.time, rank: { ...rank, finish: row.finish }, entry: {
          ...base, moment: row.moment, at: instantText(attempt, row.moment), lone: rows.length === 1 } })
      }
    })
  })
  dated.sort((a, b) => compareInstants(b.at, a.at) ||
    b.rank.number - a.rank.number || b.rank.index - a.rank.index ||
    b.rank.finish - a.rank.finish || a.rank.order - b.rank.order)
  undated.sort((a, b) => a.order - b.order || b.number - a.number || b.index - a.index)
  // Core events keep their existing order (reverse of run.events). Gate entries
  // are merged in by time; a core event with no valid time never moves them.
  const out = []
  let next = 0
  for (const event of [...events].reverse()) {
    const at = instant(event.ts)
    while (at && next < dated.length && compareInstants(dated[next].at, at) > 0) out.push(dated[next++].entry)
    out.push(event)
  }
  while (next < dated.length) out.push(dated[next++].entry)
  return [...out, ...undated.map(({ number, index, order, ...entry }) => entry)]
}

function instantText(attempt, moment) {
  return moment === 'Started' ? attempt.started_at : moment === 'Approved' ? attempt.approved_at : attempt.finished_at
}

// Cursor is the source's high water mark. next_cursor includes only the page
// actually returned. A newer revision with no new events still replaces state.
export function mergeRun(previous, next) {
  if (previous?.run_id !== next.run_id || !next.after) return next
  if (next.revision < previous.revision || next.cursor < previous.cursor) return previous
  const events = previous.events.filter(e => e.seq <= next.after).concat(next.events).slice(-100)
  return { ...next, events }
}

export const states = {
  completed: 'Passed', failed: 'Failed', running: 'Running', pending: 'Pending',
  out_of_scope: 'Out of scope', skipped: 'Skipped', removed: 'Removed'
}
const running = ['active', 'waiting_for_answers', 'paused', 'cancelled', 'changes_requested']

export const isRetired = node => node.retired === true || node.status === 'retired'

export function removedIds(run) {
  const ids = new Set(run?.workflow?.removed || [])
  for (const node of run?.nodes || []) {
    if (node?.run_state === 'removed') ids.add(node.id)
  }
  return ids
}

export function skippedIds(run) {
  const ids = new Set()
  for (const entry of run?.workflow?.skips || []) if (entry?.node) ids.add(entry.node)
  for (const entry of run?.skips || []) if (entry?.node) ids.add(entry.node)
  for (const node of run?.nodes || []) {
    if (node?.status === 'skipped' || node?.run_state === 'skipped') ids.add(node.id)
  }
  return ids
}

export function isRemovedNode(node, run) {
  if (!node) return false
  if (removedIds(run).has(node.id) || node.run_state === 'removed') return true
  return node.run_state === 'out_of_scope' && /removed from (?:this )?workflow/i.test(node.reason || '')
}

function matchesAnyId(token, ids) {
  const raw = token.trim().replace(/[.;:]+$/, '')
  if (!raw) return false
  const upper = raw.toUpperCase().replace(/\s+/g, '-')
  for (const id of ids) {
    if (id === raw || id.toUpperCase() === upper || title(id).toLowerCase() === raw.toLowerCase()) return true
  }
  return false
}

// Strip references to removed or skipped stages from waiting/blocked strings so
// downstream stages never falsely say "Blocked by <removed stage>".
export function sanitizeWaitReason(text, node, run) {
  if (typeof text !== 'string' || !text.trim()) return ''
  const inactive = new Set([...removedIds(run), ...skippedIds(run)])
  if (!inactive.size) return text
  const match = text.trim().match(/^(waiting for|blocked by)\s+(.+)$/i)
  if (!match) {
    // Also catch prose like "missing output from REPRODUCE" mentioning an inactive stage ID.
    for (const id of inactive) {
      const pattern = new RegExp('\\b' + id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '\\b', 'i')
      if (pattern.test(text)) return fallbackWaitReason(node, run, inactive)
    }
    return text
  }
  const parts = match[2].split(/(?:\s*,\s*|\s*\+\s*|\s+and\s+)/i).map(s => s.trim()).filter(Boolean)
  const kept = parts.filter(part => !matchesAnyId(part, inactive))
  if (kept.length === parts.length) return text
  if (kept.length) return 'Waiting for ' + kept.join(', ')
  return fallbackWaitReason(node, run, inactive)
}

function fallbackWaitReason(node, run, inactive) {
  const completed = new Set((run?.nodes || []).filter(n => n?.status === 'completed' || n?.run_state === 'completed').map(n => n.id))
  const activeDeps = (node?.dependencies || []).filter(dep => !inactive.has(dep) && !completed.has(dep))
  if (!activeDeps.length) return ''
  const labelFor = id => run?.nodes?.find(n => n.id === id)?.name || id
  return 'Waiting for ' + activeDeps.map(labelFor).join(', ')
}

export function cleanBlockedReasons(node, run) {
  if (!node || isRemovedNode(node, run)) return []
  const out = []
  for (const reason of node.blocked_reasons || []) {
    const cleaned = sanitizeWaitReason(reason, node, run)
    if (cleaned && !out.includes(cleaned)) out.push(cleaned)
  }
  return out
}

function latestAttemptReason(node) {
  return [...(node?.attempts || [])].reverse().find(a => typeof a?.reason === 'string' && a.reason.trim())?.reason || ''
}

// Where a node stands in this run. The worker supplies run_state and a reason.
// An older snapshot without them falls back to the node's own status.
export function stateOf(node, run) {
  if (isRemovedNode(node, run)) {
    const reason = typeof node.reason === 'string' && /removed/i.test(node.reason) ? node.reason : 'Removed from this workflow'
    return { state: 'out_of_scope', removed: true, reason }
  }
  if (node.run_state) {
    const rawReason = node.run_state === 'failed'
      ? (latestAttemptReason(node) || node.reason || '')
      : (node.reason || node.skip?.reason || '')
    const reason = node.run_state === 'pending' ? sanitizeWaitReason(rawReason, node, run) : rawReason
    return { state: node.run_state, reason }
  }
  if (node.status === 'skipped') return { state: 'skipped', reason: node.skip?.reason || '' }
  if (node.status === 'completed') return { state: 'completed', reason: '' }
  if (node.status === 'failed') return { state: 'failed', reason: latestAttemptReason(node) || node.reason || '' }
  if (running.includes(node.status)) return { state: 'running', reason: '' }
  if (!run.steps.includes(node.id)) return { state: 'out_of_scope', reason: 'This run ends before ' + title(node.id) }
  const reason = cleanBlockedReasons(node, run)[0] || ''
  return { state: 'pending', reason }
}

// Every node but a retired one lands in exactly one list. Retired legacy
// nodes appear in none of them. Build's own review is read from review().
export function groups(run) {
  const out = { completed: [], failed: [], running: [], pending: [], out_of_scope: [], skipped: [] }
  for (const node of run.nodes) {
    if (isRetired(node)) continue
    const { state } = stateOf(node, run)
    out[Object.hasOwn(out, state) ? state : 'pending'].push(node)
  }
  return out
}

// The review done inside Build, apart from any legacy node.
export function buildReview(run) {
  const build = run.nodes.find(node => node.id === 'BUILD')
  const items = build?.review_evidence || build?.artifacts?.filter(a => a.family === 'self_review') || []
  return items
}

// Retries and skips side by side for the run history. An entry without a reason is never shown as history.
export function history(run) {
  const reasoned = row => typeof row?.reason === 'string' && row.reason.trim() !== ''
  const retries = (run.retries || []).filter(reasoned).map(row => ({ kind: 'retry', title: `${title(row.trigger)} → Build · attempt ${row.attempt}`,
    detail: row.remaining == null ? null : `${row.remaining} ${row.remaining === 1 ? 'retry' : 'retries'} left`, reason: row.reason.trim() }))
  const skips = (run.skips || []).filter(reasoned).map(row => ({ kind: 'skip', title: `${title(row.node)} skipped`, detail: row.rule || null, reason: row.reason.trim() }))
  return [...retries, ...skips]
}

const redSources = ['VERIFY', 'CI-WATCH', 'BOT-FEEDBACK', 'VALIDATE', 'REVIEW-APP']
const redKinds = ['tool', 'check', 'review']

const schedulerLock = /^reader cannot start while /i

// Steps whose red result sent the run back to Build, with their failure evidence.
export function loops(run) {
  return run.nodes.filter(node => (redSources.includes(node.id) || redKinds.includes(node.kind)) && stateOf(node, run).state === 'failed')
    .map(node => {
      const blocked = (node.blocked_reasons || []).find(reason => typeof reason === 'string' && !schedulerLock.test(reason))
      return {
        id: node.id, name: node.name || title(node.id),
        evidence: latestAttemptReason(node) || blocked || stateOf(node, run).reason || 'Failed',
        sha: node.candidate_sha || node.artifacts?.find(a => a.candidate_sha)?.candidate_sha || null
      }
    })
}

const limitLabels = {
  max_build_attempts: { title: 'Stopped at build-attempt limit', name: 'build-attempt' },
  max_model_calls: { title: 'Stopped at model-call limit', name: 'model-call' },
  max_run_seconds: { title: 'Stopped at run-time limit', name: 'run-time' },
  max_loop_ticks: { title: 'Stopped at loop-tick limit', name: 'scheduler-tick' }
}

// Core records every pause as status "paused". A pause caused by the BUILD fix-round limit,
// a RunGuard safety ceiling (RunLimitExceeded), or a BUILD sandbox denial is a hard stop:
// it gets the red Stopped guide with tailored recovery steps. Ordinary pauses stay Paused.
export function stopInfo(run) {
  if (run?.status !== 'paused') return null
  const raw = typeof run.error === 'string' ? run.error.trim() : ''
  const error = raw.replace(/^(?:Giraffe::)?(?:RunLimitExceeded|Error|StandardError):\s*/i, '').trim()

  const fixLimit = /fix[- ]round limit/i.test(error) || (run.nodes || []).some(node => node?.build_recovery?.reason === 'fix_round_limit')
  if (fixLimit) {
    return { paused: true, stopped: true, kind: 'fix_round_limit', fixLimit: true, title: 'Stopped at fix-round limit', error, summary: error }
  }

  const limitMatch = error.match(/(?:run stopped at\s+([A-Za-z0-9_-]+):\s*)?reached\s+(max_build_attempts|max_model_calls|max_run_seconds|max_loop_ticks)\s+limit\s*\(([^)]+)\)/i)
  if (limitMatch) {
    const [, step, capKey, counts] = limitMatch
    const cap = capKey.toLowerCase()
    const meta = limitLabels[cap] || { title: 'Stopped at run limit', name: cap.replaceAll('_', ' ') }
    const where = step ? title(step) : 'This run'
    const summary = `${where} reached its ${meta.name} safety ceiling (${counts}).`
    return { paused: true, stopped: true, kind: 'run_limit', fixLimit: false, cap, step: step || null, counts, title: meta.title, error, summary }
  }

  if (/BUILD sandbox blocked access|sandbox failed/i.test(error)) {
    const detail = error
      .replace(/\s*\(BUILD sandbox blocked access[^)]*\)\s*$/i, '')
      .replace(/^Claude\s+[A-Z0-9_-]+\s+(?:sandbox failed|did not return a successful structured result):\s*/i, '')
      .trim()
    const summary = detail
      ? `The Build sandbox blocked an operation: ${detail}`
      : 'The Build sandbox blocked file or network access required by this step.'
    return { paused: true, stopped: true, kind: 'sandbox', fixLimit: false, title: 'Stopped by Build sandbox', error, summary, detail }
  }

  return { paused: true, stopped: false, kind: 'paused', fixLimit: false, title: 'Paused', error, summary: error }
}

// What an operator needs to debug a paused or stopped run: the recorded reason, any failing checks or
// output excerpts already in the snapshot, and the review artifacts that can hold more detail.
export function debugInfo(run) {
  const stop = stopInfo(run)
  if (!stop) return null
  const nodes = (run.nodes || []).filter(node => node && !isRetired(node))
  const reasons = []
  const seen = new Set()
  const add = (label, text) => {
    const value = typeof text === 'string' ? text.trim() : ''
    if (!value || seen.has(label + '\0' + value)) return
    seen.add(label + '\0' + value)
    reasons.push({ label, text: value })
  }
  for (const node of nodes) {
    const name = node.name || title(node.id)
    const failed = node.status === 'failed' || node.status === 'changes_requested' || stateOf(node, run).state === 'failed'
    const report = toolReport(node)
    const failing = report ? report.required.filter(row => !row.ok) : []
    if (report && (failed || failing.length || report.warnings.length || report.fallback)) {
      if (failing.length) add('Failing checks', failing.map(row => row.label).join(', '))
      if (report.fallback) add('Fallback', report.fallback.label + ' · ' + report.fallback.action)
      for (const warning of report.warnings) add('Warning', warning)
      if (report.evidence && (failed || failing.length)) {
        if (report.evidence.regressed.length) add('Regressed files', report.evidence.regressed.join(', '))
        add('Output excerpt', report.evidence.excerpt)
      }
    }
    if (failed) {
      for (const reason of node.blocked_reasons || []) if (typeof reason === 'string' && reason.trim() !== stop.error) add(name + ' failed', reason)
    }
  }
  const artifacts = nodes.flatMap(node => node.artifacts || [])
  const reviews = artifacts.filter(item => item.family === 'self_review')
  return { ...stop, reasons, artifactCount: artifacts.length, primaryReview: reviews.at(-1) || null }
}
