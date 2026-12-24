import { button, cleanErrorText, el, icon, money, short } from './view.mjs'
import { evidenceState, names, title } from './model.mjs'
import { adoptPrId, choices, endings, loopExitLabel, uuid } from './studio-model.mjs'
import { select } from './studio-fields.mjs'
import { previewView } from './project-view.mjs'
import { analyzePreview } from './project-model.mjs'
import { pullRequest } from './pull-request.mjs'

const demo = { github_repo: 'example/storefront', base: 'origin/main', pr_base: 'main',
  runner: 'claude', model: 'sonnet', run_budget_usd: 25, store: 'local', backend: 'local', destination: 'This machine', checks: 2 }

const actions = {
  review: ['New run', 'Review run', 'Checking issue…'],
  start: ['Review run', 'Start run', 'Starting…'],
  answer: ['Answer question', 'Save answer', 'Saving…'],
  approve: ['Review approval', 'Approve step', 'Approving…'],
  request_changes: ['Request changes', 'Request changes', 'Sending…'],
  cancel: ['Cancel this run?', 'Cancel run', 'Cancelling…'],
  sync: ['Sync this run?', 'Sync now', 'Syncing…'],
  resume: ['Resume this run?', 'Resume run', 'Resuming…'],
  promote: ['Continue to Done?', 'Continue to Done', 'Continuing…'],
  project_tick: ['Advance project schedule?', 'Advance schedule', 'Scheduling…'],
  restore: ['Restore from Temper', 'Restore run', 'Restoring…']
}

const preferences = new Map()

function preferenceFor(project, preview) {
  if (!project?.workflows) return {}
  const key = (preview ? 'example:' : 'workflow:') + project.github_repo
  if (!preview && !preferences.has(key)) {
    try { preferences.set(key, localStorage.getItem(key)) } catch { /* Use the panel session. */ }
  }
  return { key, preferred: preferences.get(key) }
}

export function prefer(form, checked, preview) {
  if (form.pr || !form.workflow || form.workflow.id === adoptPrId) return
  form.preferred = checked ? form.workflow.id : null
  preferences.set(form.key, form.preferred)
  if (!preview) {
    try {
      if (checked) localStorage.setItem(form.key, form.preferred)
      else localStorage.removeItem(form.key)
    } catch { /* Some Orca frames only support a session preference. */ }
  }
}

export function workspaceLabels(workspaces = []) {
  const items = workspaces.map(w => ({ w, label: w.name }))
  const count = () => {
    const map = new Map()
    for (const item of items) map.set(item.label, (map.get(item.label) || 0) + 1)
    return map
  }
  let counts = count()
  for (const item of items) {
    if (counts.get(item.label) > 1 && item.w.project && item.w.project !== item.w.name) {
      item.label = item.w.project + ' / ' + item.w.name
    }
  }
  counts = count()
  for (const item of items) {
    if (counts.get(item.label) > 1 && item.w.branch) {
      item.label = item.label + ' (' + item.w.branch + ')'
    }
  }
  counts = count()
  for (const item of items) {
    if (counts.get(item.label) > 1) {
      const tag = item.w.id.length > 8 ? item.w.id.slice(0, 8) : item.w.id
      item.label = item.label + ' · ' + tag
    }
  }
  return new Map(items.map(item => [item.w.id, item.label]))
}

export function repositoryOptions(state) {
  if (state?.preview) return []
  const workspaces = state?.workspaces || []
  // Open repositories without a configuration can be chosen here too: that opens their setup.
  const setup = (state?.setupWorkspaces || []).filter(w => !workspaces.some(known => known.id === w.id))
  if (!workspaces.length && !state.pinned && !['none', 'setup'].includes(state.target?.kind)) return []
  if (!workspaces.length && !state.pinned && setup.length < 2) return []
  const labels = workspaceLabels([...workspaces, ...setup])
  const options = []
  if (state.target?.kind === 'none') {
    options.push({ value: 'no-repository', label: 'No repository selected', kind: 'none' })
  }
  if (state.pinned) {
    const pinnedLabel = state.pinnedRepo ? 'Pinned in Settings (' + state.pinnedRepo + ')' : 'Pinned in Settings'
    options.push({ value: '', label: pinnedLabel, kind: 'pinned' })
  } else if (workspaces.length || state.target?.kind === 'none') {
    options.push({ value: '', label: 'Follow focused workspace', kind: 'focused' })
  }
  for (const w of workspaces) {
    options.push({ value: w.id, label: labels.get(w.id) || w.name, kind: 'workspace', workspace: w })
  }
  for (const w of setup) {
    options.push({ value: w.id, label: 'Set up ' + (labels.get(w.id) || w.name) + '…', kind: 'setup', workspace: w })
  }
  return options
}

export function selectedRepositoryValue(state) {
  if (state?.switchingTo !== null && state?.switchingTo !== undefined) return state.switchingTo
  const kind = state?.target?.kind
  if (kind === 'setup') return state.unconfiguredWorkspace?.id || ''
  if (kind === 'none') return 'no-repository'
  if (kind === 'pinned' || kind === 'focused') return ''
  return state?.activeWorkspace?.id || ''
}

export function targetSource(state) {
  if (state?.preview) return null
  const kind = state?.target?.kind
  if (!kind || kind === 'none' || kind === 'setup') return null
  if (kind === 'pinned') return 'Pinned in Settings'
  const ws = state.activeWorkspace
  const label = ws ? (workspaceLabels(state.workspaces || []).get(ws.id) || ws.name) : null
  if (kind === 'selected') return label ? 'Selected workspace · ' + label : 'Selected workspace'
  if (kind === 'focused') return label ? 'Focused workspace · ' + label : 'Focused workspace'
  return null
}

export function deliveryNote(project, workflow, { isPr = false } = {}) {
  if (isPr || !workflow || workflow.id === adoptPrId) return null
  const root = (project?.workflows || []).find(w => w.id === 'default')
  if (!root?.finish) return null
  if (root.finish !== 'DONE') {
    const cap = endings[root.finish] || title(root.finish)
    if (workflow.finish && workflow.finish !== root.finish) {
      const stop = endings[workflow.finish] || title(workflow.finish)
      return 'Short workflow template: stops at ' + stop + '. This repository configuration also caps runs at ' + cap + ' (no delivery through Done).'
    }
    return 'Repository delivery cap: this repository’s Giraffe config stops runs at ' + cap + ', so delivery through Done is unavailable here.'
  }
  if (workflow.finish && workflow.finish !== 'DONE') {
    const stop = endings[workflow.finish] || title(workflow.finish)
    const delivery = project.workflows.some(w => w.id === 'giraffe-draft-pr')
    return 'Short workflow template: this workflow stops at ' + stop + '. ' + (delivery
      ? 'This repository supports delivery through Done with ' + root.name + '.'
      : 'The repository does not offer Draft PR. Check whether its configuration permits Publish.')
  }
  return null
}

export function newRun(state, text, selected, options = {}) {
  const project = state.preview ? { ...demo, workflows: choices(state.samples) } : state.project
  const preference = preferenceFor(project, state.preview)
  const choicesHere = project?.workflows || []
  const adopt = choicesHere.find(w => w.id === adoptPrId) || null
  const nonPr = choicesHere.filter(w => w.id !== adoptPrId)
  const preferredWorkflow = nonPr.find(w => w.id === preference.preferred) || nonPr[0] || choicesHere[0]
  const resolvedText = text ?? (state.preview ? (selected === adoptPrId ? 'example/storefront#42' : 'DEMO-42') : '')
  const pr = pullRequest(resolvedText)
  const issueWorkflow = (options.issueWorkflow && nonPr.find(w => w.id === options.issueWorkflow)) ||
    (selected && nonPr.find(w => w.id === selected)) || preferredWorkflow
  const workflow = pr ? adopt : issueWorkflow
  const targetKey = state.target?.key ?? state.targetKey
  return { action: 'review', text: resolvedText, pr, project, workflow, issueWorkflow, target: targetKey, ...preference }
}

function updateTarget(form) {
  const previous = form.pr
  form.pr = pullRequest(form.text)
  if (!previous && form.pr) {
    if (form.workflow && form.workflow.id !== adoptPrId) form.issueWorkflow = form.workflow
    form.workflow = form.project?.workflows?.find(w => w.id === adoptPrId) || null
  } else if (previous && !form.pr) {
    form.workflow = form.issueWorkflow
  }
  return previous?.number !== form.pr?.number || previous?.repository !== form.pr?.repository
}

// Keep the input mounted so browser undo, selection and composition survive a change of target.
export function updateEntry(state, field) {
  const { form } = state
  form.text = field.value
  if (form.action === 'review' && updateTarget(form)) {
    field.form.querySelector('.with-icon .icon')?.replaceWith(icon(form.pr ? 'pull' : 'issue'))
    field.form.querySelector('.launch-details')?.replaceWith(launchDetails(form, state))
  }
  const next = field.form.querySelector('[type="submit"]')
  if (next) next.disabled = form.action !== 'request_changes' && entryBlocked(form)
}

function entryBlocked(form) {
  return !form.text.trim() || !!(form.pr && form.project?.workflows && !form.workflow)
}

export function chooseWorkflow(form, id) {
  if (form.pr && id !== adoptPrId) return
  form.workflow = form.project.workflows.find(w => w.id === id)
  form.error = null
  if (form.workflow && form.workflow.id !== adoptPrId) form.issueWorkflow = form.workflow
}

export function restoreRun(state) {
  const dest = state.project?.destination || state.run?.storage?.destination || ''
  const context = typeof dest === 'string' && dest.startsWith('+') ? dest : ''
  return { action: 'restore', run_id: '', context, ticket: '' }
}

export function runAction(state, action, value) {
  const { run } = state
  if (state.preview || !run?.actions?.includes(action === 'request_changes' ? 'approve' : action) || state.error) return
  if (action === 'answer' && value === 'all') {
    const questions = (run.questions || []).filter(q => q.kind !== 'approval')
    if (!questions.length) return
    const answers = Object.fromEntries(questions.map(q => [q.id, '']))
    return { action, batch: true, questions, answers, text: '', id: run.run_id, revision: run.revision, ticket: run.ticket }
  }
  const decision = ['answer', 'approve', 'request_changes'].includes(action)
  const question = decision ? run.questions.find(q => q.id === value) : null
  if (decision && !question) return
  const interruption = action === 'resume' ? run.build_interruption || null : null
  const recovery = interruption ? { edits: 'keep', extra_turns: '' } : null
  return { action, question, text: '', id: run.run_id, revision: run.revision, ticket: run.ticket, interruption, recovery }
}

export function batchProgress(form) {
  const total = form?.questions?.length || 0
  const filled = (form?.questions || []).filter(q => String(form.answers?.[q.id] ?? '').trim()).length
  return { filled, total }
}

function input(form, answer) {
  const note = form.action === 'request_changes'
  const field = el(answer ? 'textarea' : 'input', 'entry')
  field.value = form.text
  field.id = 'entry'
  field.autocomplete = 'off'
  field.maxLength = note ? 4096 : answer ? 16384 : 1024
  field.disabled = !!form.busy
  field.readOnly = !!(form.pending || form.blocked)
  field.placeholder = note ? 'What should change? (optional)' : answer ? 'Write your answer…' : 'GIR-123, issue link, project link or #42'
  if (!answer) field.spellcheck = false
  const caption = el('label', 'caption', note ? 'Note for the next attempt' : answer ? 'Your answer' : 'Issue or pull request')
  caption.htmlFor = field.id
  return el('div', 'input-group', caption, el('div', answer ? '' : 'with-icon', answer ? null : icon(form.pr ? 'pull' : 'issue'), field))
}

function wrapped(text) {
  const code = el('code', '', text)
  code.style.overflowWrap = 'anywhere'
  code.style.minWidth = '0'
  code.style.textAlign = 'right'
  return code
}

function pin(ref, sha) {
  const code = sha ? el('code', 'sha', short(sha)) : null
  if (code) code.title = sha
  return el('span', 'pr-pin', ref ? el('code', '', ref) : null, code)
}

const deliveryLabels = [
  ['CI-WATCH', 'CI'],
  ['BOT-FEEDBACK', 'bot feedback'],
  ['VALIDATE', 'validation'],
  ['REVIEW-APP', 'review app'],
  ['DESC-SYNC', 'description sync']
]

function joinProse(items) {
  if (items.length <= 1) return items[0] || ''
  return items.slice(0, -1).join(', ') + ' and ' + items.at(-1)
}

function stageActive(workflow, id) {
  if (!workflow) return true
  if ((workflow.removed || []).includes(id)) return false
  if ((workflow.skips || []).some(entry => entry.node === id)) return false
  if (Array.isArray(workflow.steps) && workflow.steps.length && !workflow.steps.includes(id)) return false
  return true
}

function publishCapable(project, workflow) {
  if (!stageActive(workflow, 'PUBLISH')) return false
  if (workflow?.finish !== 'DONE') return true
  const workflows = project?.workflows
  if (!Array.isArray(workflows) || !workflows.length) return true
  const root = workflows.find(w => w.id === 'default')
  if (root?.finish === 'DONE' && !workflows.some(w => w.id === 'giraffe-draft-pr')) return false
  return true
}

export function workflowChangesSummary(workflow) {
  if (!workflow) return ''
  const parts = []
  const removed = workflow.removed || []
  const skips = (workflow.skips || []).map(entry => entry.node).filter(Boolean)
  if (removed.length) parts.push('Removed: ' + removed.map(title).join(', '))
  if (skips.length) parts.push('Skipped: ' + skips.map(title).join(', '))
  return parts.join(' · ')
}

// Describe what the selected workflow will actually execute, never promising stages
// that were removed or skipped in Workflow Studio.
export function launchExplanation(workflow, { isPr = false, review = false, project = null } = {}) {
  if (workflow?.finish === 'VERIFY') {
    const hasBuild = stageActive(workflow, 'BUILD')
    const hasVerify = stageActive(workflow, 'VERIFY')
    const lead = hasBuild && hasVerify ? 'Build and verify locally.'
      : hasVerify ? 'Verify locally without Build.'
      : hasBuild ? 'Build locally without Verify.'
      : 'Run the active steps locally.'
    return lead + ' This can spend model budget. No push or draft PR.'
  }
  if (workflow?.finish === 'PLAN') {
    return isPr
      ? 'Review the pull request and write a takeover plan. This can spend model budget. No code changes or publication.'
      : 'Stop after planning. This can spend model budget. No implementation or publication.'
  }
  if (workflow?.finish === 'DONE') {
    const hasPublish = publishCapable(project, workflow)
    const postActive = deliveryLabels.filter(([id]) => stageActive(workflow, id)).map(([, label]) => label)
    if (hasPublish && postActive.length) {
      return 'Giraffe will run in the background. It can spend model budget, push a branch, open a draft PR, then continue through ' +
        joinProse(postActive) + '. It is delivered only when Done passes.'
    }
    if (hasPublish) {
      return 'Giraffe will run in the background. It can spend model budget, push a branch, open a draft PR, then finish at Done. It is delivered only when Done passes.'
    }
    if (postActive.length) {
      return 'Giraffe will run in the background. It can spend model budget and continue through ' +
        joinProse(postActive) + ' to Done (without Publish). It is delivered only when Done passes.'
    }
    return 'Giraffe will run in the background. It can spend model budget and finish at Done (without Publish). It is delivered only when Done passes.'
  }
  if (review) {
    return 'Giraffe will run in the background. It can spend model budget, push a branch and open a draft PR. Stopping at the draft is intentional and does not mean delivered.'
  }
  return isPr
    ? 'Review the pull request and pinned commits before starting.'
    : 'Review the issue and commit before starting.'
}

function target(project, sha, workflow, pr, typedPr, state) {
  const account = project.runner === 'claude' ? 'Claude · ' + title(project.model) : 'Scripted'
  const line = (label, content) => el('div', 'between', el('span', 'muted', label), content)
  const commit = el('code', '', short(sha))
  if (sha) commit.title = sha
  const backendLabel = project.backend ? (names[project.backend] || title(project.backend)) : null
  const sourceLabel = targetSource(state)
  const repo = pr?.repository || project.github_repo
  const ref = pr ? el('div', 'ref', icon('pull'), el('code', '', 'PR #' + pr.number)) :
    typedPr ? el('div', 'ref', icon('pull'), el('code', '', (typedPr.repository ? typedPr.repository + '#' : 'PR #') + typedPr.number)) :
      el('div', 'ref', icon('branch'), el('code', '', project.base), sha ? commit : null)
  const runsChecks = workflow?.finish !== 'PLAN' && (stageActive(workflow, 'BUILD') || stageActive(workflow, 'VERIFY'))
  const destinationLine = (!workflow || workflow.finish === 'PUBLISH')
    ? line('Draft into', el('code', '', project.pr_base))
    : workflow.finish === 'DONE'
      ? (publishCapable(project, workflow) ? line('Deliver into', el('code', '', project.pr_base)) : line('Stop after', 'Done (no PR)'))
      : line('Stop after', title(workflow.finish))
  return el('section', 'target',
    el('div', 'repository', icon('repo'), el('strong', '', repo)),
    ref,
    el('div', 'details',
      sourceLabel ? line('Source', sourceLabel) : null,
      pr ? line('PR head', pin(pr.head_ref, pr.head_sha || sha)) : null,
      pr ? line('Compare base', pin(pr.base_ref, pr.base_sha)) : null,
      destinationLine,
      line('Runner', account), line('Run budget', el('code', '', money(project.run_budget_usd))),
      runsChecks ? line('Checks', String(project.checks)) : null, line('Storage', title(project.store)),
      backendLabel ? line('Backend', backendLabel) : null,
      project.destination ? line('Destination', wrapped(project.destination)) : null))
}

function repositorySourceHelp(state) {
  const kind = state?.target?.kind
  if (kind === 'pinned') return 'Using the configuration pinned in Giraffe settings.'
  if (kind === 'selected') {
    return state.pinned
      ? 'Using the selected local workspace. Choose Pinned in Settings to return to your settings config.'
      : 'Using the selected local workspace.'
  }
  if (kind === 'focused') return 'Using the focused Orca workspace.'
  if (kind === 'none') {
    return state.focusedWorkspace && !state.focusedWorkspace.configured
      ? 'Focused workspace ' + state.focusedWorkspace.name + ' has no Giraffe configuration.'
      : 'No repository selected.'
  }
  return ''
}

function repositoryChooser(form, state) {
  const options = repositoryOptions(state)
  if (state.preview) return null
  const rescan = button('compact', 'rescan-repositories', '', 'Rescan workspaces')
  rescan.disabled = !!form.busy || !!form.pending
  if (options.length <= 1) return rescan
  const picker = select('repository', selectedRepositoryValue(state), options.map(o => [o.value, o.label]))
  picker.id = 'repository'
  picker.disabled = !!form.busy || !!form.pending
  const label = el('label', 'caption', 'Change repository')
  label.htmlFor = picker.id
  const help = repositorySourceHelp(state)
  const box = el('div', 'wf-chooser repo-chooser', label, picker, rescan, help ? el('p', 'wf-help', help) : null)
  box.style.margin = '0 0 18px'
  return box
}

function repositoryHint(state) {
  if (state?.focusedWorkspace && !state.focusedWorkspace.configured && state.workspaces?.length) {
    return 'The focused workspace (' + state.focusedWorkspace.name + ') has no Giraffe configuration. Choose a configured repository above to start a run.'
  }
  if (state?.workspaces?.length) {
    return 'No repository is selected yet. Choose a configured repository above to start a run.'
  }
  if (state?.focusedWorkspace && !state.focusedWorkspace.configured) {
    return 'The focused workspace (' + state.focusedWorkspace.name + ') has no Giraffe configuration. Add .giraffe/config.yml or config/orca.json to a local Orca workspace, or set optional paths in Settings → Plugins → Giraffe.'
  }
  return 'Add .giraffe/config.yml or config/orca.json to a local Orca workspace, or set optional paths in Settings → Plugins → Giraffe. Then return here to start a run.'
}

function chooser(form) {
  const all = form.project.workflows
  const items = all.filter(w => (w.id === adoptPrId) === Boolean(form.pr))
  const labels = items.map(w => w.name === endings[w.finish] ? w.name : w.name + ' · ' + endings[w.finish])
  const picker = select('workflow', form.workflow?.id, items.map((w, index) => {
    const label = labels[index]
    return [w.id, labels.indexOf(label) === labels.lastIndexOf(label) ? label : `${label} (${w.scope || 'workflow'}: ${w.id})`]
  }))
  picker.id = 'workflow'
  picker.disabled = !!form.busy || !items.length
  const label = el('label', 'caption', 'Workflow')
  label.htmlFor = picker.id
  const open = button('studio-link', 'studio', '', icon('studio'), 'Workflow Studio')
  open.disabled = !!form.busy
  const star = el('input', '')
  star.type = 'checkbox'
  star.id = 'preferred'
  star.disabled = !!form.busy
  star.checked = form.workflow?.id === form.preferred
  const preferControl = !form.pr && items.length > 1 ?
    el('label', 'wf-prefer', star, 'Use by default for this repository') :
    form.pr && items.length ? el('p', 'wf-help', 'Pull requests run with Adopt PR.') : null
  const missing = !all.length ? el('p', 'notice failed', 'Could not load the workflow library.') :
    form.pr && !items.length ? el('p', 'notice failed', 'Adopt PR is unavailable for this repository.') : null
  return el('div', 'wf-chooser', el('div', 'between', label, open), picker, preferControl, missing)
}

function overview(workflow) {
  const skippedIds = new Set((workflow.skips || []).map(entry => entry.node))
  const removed = workflow.removed || []
  const activeCount = workflow.steps.filter(id => !skippedIds.has(id)).length
  const counts = skippedIds.size
    ? activeCount + ' active · ' + skippedIds.size + ' skipped' + (removed.length ? ' · ' + removed.length + ' removed' : '')
    : workflow.steps.length + ' steps' + (removed.length ? ' · ' + removed.length + ' removed' : '')
  const summary = el('summary', '', icon('flow'), el('strong', '', workflow.name),
    el('span', 'muted', 'v' + workflow.version + ' · ' + counts), icon('down'))
  const rows = workflow.steps.map(id => {
    const node = workflow.nodes.find(n => n.id === id)
    const settings = node || workflow.settings[id]
    const note = [settings?.prompt, settings?.check, settings?.model, settings?.budget && money(settings.budget)].filter(Boolean).join(' · ')
    const skip = (workflow.skips || []).find(entry => entry.node === id)
    const loop = (workflow.loops || []).find(entry => entry.trigger === id)
    const cls = [node ? 'added' : '', skip ? 'skipped' : ''].filter(Boolean).join(' ')
    return el('li', cls, node?.name || title(id), note ? el('div', 'muted', note) : null,
      skip ? el('div', 'muted', 'Skipped · ' + skip.reason) : null,
      loop ? el('div', 'muted', 'Returns to Build on failure · up to ' + loop.retries + ' ' + (loop.retries === 1 ? 'retry' : 'retries') + ' · ' + loopExitLabel(loop.exit)) : null)
  })
  const parents = workflow.lineage?.map(t => t.name + ' v' + t.version).join(' → ')
  return el('details', 'wf-overview', summary, parents ? el('p', 'wf-help', 'Based on ' + parents) : null, el('ol', '', ...rows),
    removed.length ? el('p', 'wf-help wf-removed-note', 'Removed stages: ' + removed.map(title).join(', ')) : null,
    el('p', 'wf-help', 'This version is pinned when the run starts. Later edits apply to new runs only.'),
    workflow.digest ? el('code', 'muted', 'Workflow ' + workflow.digest.slice(0, 12)) : null)
}

function launch(form, state) {
  const review = form.plan
  const section = el('div', 'launch')
  const switcher = repositoryChooser(form, state)
  if (switcher) section.append(switcher)
  if (!form.project) {
    section.append(el('p', 'hint', repositoryHint(state)))
    return section
  }
  if (review) {
    section.append(el('div', 'issue-preview', el('div', 'key', icon(review.pull_request ? 'pull' : 'issue'), review.ticket.id),
      el('strong', '', review.ticket.title)))
  } else section.append(input(form, false))
  section.append(launchDetails(form, state))
  return section
}

function launchDetails(form, state) {
  const review = form.plan
  const project = review?.project || form.project
  const pr = review?.pull_request
  const isPr = Boolean(pr || form.pr)
  const section = el('div', 'launch-details')
  if (!review && project.workflows) section.append(chooser(form))
  if (review?.project_graph) section.append(previewView(review.project_graph, { showHeading: !review.ticket?.title }))
  if (review?.workflow) section.append(overview(review.workflow))
  const selected = review?.workflow || form.workflow
  section.append(target(project, review?.base_sha, selected, pr, !review ? form.pr : null, state))
  const changes = workflowChangesSummary(selected)
  if (changes) section.append(el('p', 'explain wf-changes', changes + '.'))
  const delivery = deliveryNote(project, selected, { isPr })
  if (delivery) section.append(el('p', 'explain wf-delivery', delivery))
  if (state.preview) section.append(el('p', 'explain', 'Sample data only. Nothing will be launched.'))
  else if (project.dry_run) section.append(el('p', 'explain', isPr ?
    'Dry run only. You can review the pull request, but this configuration prevents a launch.' :
    'Dry run only. You can review the issue, but this configuration prevents a launch.'))
  else section.append(el('p', 'explain', launchExplanation(selected, { isPr, review: Boolean(review), project })))
  return section
}

// What the operator is approving: the exact commit, its diff and the verification evidence.
// Values the controller did not provide are said to be missing, never invented.
function gateEvidence(question, run) {
  const box = el('div', 'gate-evidence',
    el('div', 'between', el('strong', '', question.role), el('span', 'badge gate-state', 'Not approved')))
  box.append(el('p', 'explain', 'Verified commit'),
    question.candidate_sha ? el('code', 'identifier', question.candidate_sha) : el('p', 'muted', 'No candidate commit recorded.'))
  box.append(el('p', 'explain', 'Diff'), el('p', 'gate-diff', question.diff_summary || 'No diff summary was provided for this candidate.'))
  box.append(el('p', 'explain', 'Verification digest'),
    question.verification_sha256 ? el('code', 'identifier', question.verification_sha256) : el('p', 'muted', 'No verification digest recorded.'))
  const artifacts = (run.nodes.find(n => n.id === 'VERIFY')?.artifacts || [])
  box.append(el('p', 'explain', 'Verification evidence'))
  if (!artifacts.length) box.append(el('p', 'muted', 'No verification evidence recorded.'))
  for (const item of artifacts) {
    const current = evidenceState(item, run.candidate_sha)
    box.append(el('div', 'gate-proof', el('div', 'between', el('span', '', title(item.family)), el('span', 'badge ' + current, names[current] || title(current))),
      el('code', 'identifier', item.content_sha256)))
  }
  if (run.workflow) box.append(el('p', 'explain', run.workflow.name + ' · v' + run.workflow.version))
  return box
}

function recoveryControls(form) {
  const info = form.interruption
  if (!info) return null
  const locked = !!(form.busy || form.pending || form.blocked)
  const box = el('section', 'recovery-box')
  const files = [...(info.modified || []), ...(info.untracked || [])]
  if (files.length) {
    box.append(el('p', 'caption', 'Uncommitted worktree edits (' + files.length + ')'),
      el('ul', 'interruption-files', ...files.map(file => el('li', '', el('code', '', file)))))
    const radio = (value, text) => {
      const input = el('input', '')
      input.type = 'radio'
      input.name = 'recovery-edits'
      input.value = value
      input.checked = form.recovery.edits === value
      input.disabled = locked
      return el('label', 'recovery-choice', input, el('span', '', text))
    }
    box.append(el('div', 'recovery-options',
      radio('keep', 'Keep edits (default)'),
      radio('discard', 'Discard edits and reset worktree')))
  }
  if (info.has_max_turns) {
    const cap = info.remaining_turns ?? 0
    if (cap > 0) {
      const turns = el('input', 'entry')
      turns.id = 'extra-turns'
      turns.type = 'number'
      turns.min = '1'
      turns.max = String(cap)
      turns.step = '1'
      turns.value = form.recovery.extra_turns
      turns.placeholder = 'Optional (1–' + cap + ')'
      turns.disabled = locked
      const caption = el('label', 'caption', 'Add extra turns (optional)')
      caption.htmlFor = turns.id
      box.append(el('div', 'recovery-turns', caption, turns,
        el('p', 'muted', 'Current budget: ' + info.current_turns + ' / ' + info.max_turns + ' turns (max +' + cap + ').')))
    } else {
      box.append(el('p', 'muted', 'Turn limit cap (' + info.max_turns + ') already reached.'))
    }
  }
  return box
}

function batchInputs(form) {
  const locked = !!(form.busy || form.pending || form.blocked)
  const { filled, total } = batchProgress(form)
  const box = el('div', 'batch-questions',
    el('p', 'batch-progress muted', filled + ' of ' + total + ' answered'))
  box.firstElementChild.id = 'batch-progress'
  form.questions.forEach((q, index) => {
    const field = el('textarea', 'entry batch-entry')
    field.id = 'batch-entry-' + index
    field.dataset.questionId = q.id
    field.value = form.answers[q.id] || ''
    field.maxLength = 16384
    field.rows = 3
    field.disabled = !!form.busy
    field.readOnly = locked
    field.placeholder = 'Write your answer…'
    const caption = el('label', 'caption', (index + 1) + ' of ' + total + ' · ' + title(q.role))
    caption.htmlFor = field.id
    box.append(el('div', 'batch-item', caption, el('p', 'prompt', q.text), el('code', 'identifier', q.id), field))
  })
  return box
}

function restoreInputs(form) {
  const locked = !!(form.busy || form.pending)
  const field = (id, label, value, placeholder) => {
    const input = el('input', 'entry')
    input.id = id
    input.value = value || ''
    input.placeholder = placeholder
    input.autocomplete = 'off'
    input.spellcheck = false
    input.disabled = !!form.busy
    input.readOnly = locked
    const caption = el('label', 'caption', label)
    caption.htmlFor = id
    return el('div', 'input-group', caption, input)
  }
  return el('section', 'change restore-form',
    field('restore-context', 'Temper context', form.context, '+team/project'),
    field('restore-run-id', 'Run ID', form.run_id, 'UUID of the mirrored run'),
    field('restore-ticket', 'Ticket ID (optional)', form.ticket, 'Inferred from Temper if left blank'),
    el('p', 'explain', 'Restores the last synced checkpoint into a managed read-only folder under your runs directory. Nothing is pushed or resumed.'))
}

function change(form, run) {
  const notes = {
    approve: 'Approval applies only to this commit and this gate. A changed candidate needs fresh verification and approval. You will still need to resume the run.',
    request_changes: 'Nothing is pushed or opened and publication stays blocked. A repaired candidate needs fresh verification and approval.',
    answer: 'Giraffe will use this answer on resume. Leave out passwords and API keys.',
    cancel: 'Giraffe will stop at the next safe point. The history and worktree will remain. A cancelled run cannot resume.',
    resume: run.workflow?.finish === 'DONE'
      ? (stageActive(run.workflow, 'CI-WATCH') ? 'Continue from the last checkpoint through CI, review gates and Done.' : 'Continue from the last checkpoint to Done.')
      : run.workflow && run.workflow.finish !== 'PUBLISH' ? 'Continue to ' + title(run.workflow.finish) + ' with the remaining budget. No push or draft PR.' :
      'Continue from the last checkpoint. Giraffe can use the remaining budget, push a branch and open a draft PR.',
    promote: 'Promote this run’s workflow from Draft PR to Done and continue through CI Watch, Bot Feedback, Validate, Review App, Desc Sync and Done on the existing pull request. No duplicate run or draft PR will be created.',
    sync: 'Copy the local journal and evidence to the configured mirror. This leaves the workflow at its current step.',
    project_tick: 'Reconcile recorded child outcomes and launch newly eligible milestones and issues within configured limits.'
  }
  const box = el('section', 'change', el('div', 'issue-preview', el('div', 'key', form.ticket.id, ' · ', short(form.id)),
    el('strong', '', form.ticket.title)))
  if (form.question) box.append(el('p', 'prompt', form.question.text))
  if (form.action === 'answer' && form.batch) box.append(batchInputs(form))
  else if (form.action === 'answer' || form.action === 'request_changes') box.append(input(form, true))
  if (form.action === 'approve') box.append(gateEvidence(form.question, run))
  if (form.action === 'request_changes' && run.workflow) box.append(el('p', 'explain', run.workflow.name + ' · v' + run.workflow.version))
  if (form.action === 'resume' || form.action === 'promote') box.append(el('p', 'prompt', money(run.charged_usd) + ' of ' + money(run.budget_usd) + ' used or reserved'))
  if (form.action === 'resume' && form.interruption) box.append(recoveryControls(form))
  box.append(el('p', 'explain', notes[form.action]))
  return box
}

export function backLabel(form) {
  if (form.action !== 'start' || form.pending) return 'Back'
  if (form.plan?.pull_request || form.pr) return 'Edit pull request'
  return form.plan?.project_graph ? 'Edit project' : 'Edit issue'
}

export function formView(state) {
  const form = state.form
  const isPr = Boolean(form.plan?.pull_request || form.pr)
  const [baseHeading, baseAction, baseBusy] = actions[form.action]
  const heading = form.batch ? 'Answer questions' : baseHeading
  const action = form.batch ? 'Save answers' : baseAction
  const busy = form.action === 'review' && isPr ? 'Checking pull request…' : baseBusy
  const root = el('form', 'controls')
  const back = button('back', 'back', '', icon('back'), backLabel(form))
  back.disabled = !!form.busy
  if (state.run || state.browse || form.action !== 'review') root.append(back)
  root.append(el('h1', '', heading))
  const creating = form.action === 'review' || form.action === 'start'
  root.append(form.action === 'restore' ? restoreInputs(form) : creating ? launch(form, state) : change(form, state.run))
  if (form.error) {
    const alert = el('div', 'notice failed', cleanErrorText(form.error))
    alert.setAttribute('role', 'alert')
    root.append(alert)
  }
  if (form.blocked || (creating && (!form.project || form.project.workflows?.length === 0))) {
    root.append(button('secondary', form.action === 'start' ? 'back' : 'return', '',
      form.action === 'start' ? 'Review again' : 'Refresh runs'))
    return root
  }
  let text = form.pending ? 'Retry request' : action
  if (state.preview && form.plan) text = 'Open sample run'
  const next = el('button', 'primary' + (form.action === 'cancel' ? ' destructive' : ''),
    form.busy ? busy : text, form.busy ? null : icon(form.action === 'review' ? 'next' : form.action === 'cancel' ? 'close' : 'check'))
  next.type = 'submit'
  const unschedulable = form.action === 'start' && form.plan?.project_graph && !analyzePreview(form.plan.project_graph).launchable
  const batchEmpty = form.action === 'answer' && form.batch && batchProgress(form).filled === 0
  const restoreEmpty = form.action === 'restore' && (!String(form.context || '').trim() || !String(form.run_id || '').trim())
  next.disabled = !!form.busy || !!(form.plan?.project.dry_run) || !!unschedulable || batchEmpty || restoreEmpty ||
    (root.querySelector('#entry') && form.action !== 'request_changes' && entryBlocked(form))
  root.append(next)
  if (form.action === 'approve' && !form.busy && !form.pending) root.append(button('secondary decline', 'decline', '', 'Request changes'))
  if (form.pending && !form.busy) root.append(button('back', 'return', '', 'Check local runs'))
  if (!state.run && !state.browse && form.action === 'review' && !form.busy) {
    root.append(button('examples', 'switch', '', 'Explore sample runs', icon('arrow')))
  }
  return root
}

// Generate once per action. A transport failure retains the exact payload,
// including the revision the operator saw. A fresh review gets a new ID.
export function intent(form) {
  if (form.pending) return form.pending
  const workflow = form.plan?.workflow || form.workflow
  if (form.action === 'review' || form.action === 'start') {
    const target = form.action === 'review' ? form.target : form.plan.target
    const subject = { issue: form.text.trim(), ...(workflow && { workflow_id: workflow.id }), ...(target && { target }) }
    return form.action === 'review' ? subject : { ...subject, fingerprint: form.plan.fingerprint, request_id: form.plan.request_id }
  }
  if (form.action === 'restore') {
    const ticket = String(form.ticket || '').trim().toUpperCase()
    return { run_id: String(form.run_id || '').trim(), context: String(form.context || '').trim(), ...(ticket ? { ticket } : {}) }
  }
  if (form.action === 'project_tick') return { id: form.id }
  const request = { id: form.id, revision: form.revision, request_id: uuid() }
  if (form.action === 'resume' && form.interruption && form.recovery) {
    const hasFiles = Boolean(form.interruption.modified?.length || form.interruption.untracked?.length)
    if (hasFiles) request[form.recovery.edits === 'discard' ? 'discard_edits' : 'keep_edits'] = true
    const extra = String(form.recovery.extra_turns ?? '').trim()
    if (extra) request.extra_turns = Number(extra)
  }
  if (form.action === 'answer') {
    if (form.batch) {
      request.answers = form.questions
        .map(q => ({ question_id: q.id, answer: String(form.answers?.[q.id] ?? '') }))
        .filter(row => row.answer.trim())
    } else {
      Object.assign(request, { answer: form.text, question_id: form.question.id })
    }
  }
  if (form.action === 'approve') request.question_id = form.question.id
  if (form.action === 'request_changes') {
    request.question_id = form.question.id
    if (form.text.trim()) request.note = form.text.trim()
  }
  return request
}
