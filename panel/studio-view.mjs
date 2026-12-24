import { el, icon, button, connect } from './view.mjs'
import { title } from './model.mjs'
import { adoptPrId, canContinueDraftToDone, continuationPreview, entry, loopExitLabel, builtins, declared, droppedRequirements, kinds, endings, isBuiltin, isFileBacked, removedStageLock, stages } from './studio-model.mjs'
import { tool, symbol, nodeFields, metadata, coreFields, picker, flowFields, stageName, droppedText } from './studio-fields.mjs'

function continuationControl(studio) {
  const { library, draft, plan, invalid } = studio
  if (!canContinueDraftToDone(library, draft)) return null
  const btn = button('compact wf-continue', 'continue-done', '', icon('next'), 'Continue to Done')
  if (invalid) {
    const reason = 'Fix the problem shown above before continuing to Done.'
    btn.disabled = true
    btn.title = reason
    return { button: btn, detail: el('p', 'wf-help', reason) }
  }
  const preview = continuationPreview(library, draft, plan)
  if (!preview) return null
  if (!preview.ok) {
    btn.disabled = true
    btn.title = preview.error
    return { button: btn, detail: el('p', 'wf-help', preview.error) }
  }
  return {
    button: btn,
    detail: el('p', 'wf-help', 'Adds ' + preview.added.map(id => stageName(preview.plan, id)).join(', ') + '.')
  }
}

function presetBadge(item) {
  if (item.id === adoptPrId) return 'Pull request'
  if (item.project_mode === 'prototype') return 'Prototype'
  if (item.project_mode === 'stack') return 'Stack'
  return ''
}

function row(studio, id) {
  const { plan, draft } = studio
  const readOnly = draft.id === adoptPrId || draft.id === 'default'
  const node = plan.nodes.find(n => n.id === id)
  const tuned = plan.settings[id] && Object.keys(plan.settings[id]).length
  const locked = node && (isBuiltin(draft) || !draft.nodes.some(n => n.id === node.id))
  const mark = node ? symbol(node.kind) : symbol('core', builtins[id][0])
  const label = node?.name || title(id)
  const type = node && kinds[node.kind][0]
  const badge = node ? (type === label ? 'Before ' + title(node.before) : type) : id === draft.finish ? 'Finish' : tuned ? 'Custom' : ''
  const main = button('wf-node', 'inspect-node', id, mark, el('strong', '', label),
    locked ? icon('lock') : null, badge ? el('span', 'wf-tag', badge) : null, icon('arrow'))
  main.title = node?.prompt || node?.check || node?.tool || plan.settings[id]?.prompt || builtins[id]?.[1] || label
  const atLimit = plan.nodes.length >= studio.library.catalog.max_nodes
  const add = tool('insert', atLimit ? 'This workflow has reached its node limit.' : 'Insert before ' + label, 'plus', id)
  add.classList.add('wf-insert')
  add.disabled = !!node || readOnly || atLimit
  if (node || readOnly) add.hidden = true
  const flow = tool('flow', 'Connections, skip and loop for ' + label, 'branch', id)
  flow.classList.add('wf-flow')
  flow.disabled = readOnly
  if (readOnly) flow.hidden = true
  const wrap = el('div', 'step-wrap wf-wrap' + (node ? ' extension' : ''), main, add, flow)
  wrap.dataset.id = id
  const origins = plan.origins || {}
  const skip = (plan.skips || []).find(entry => entry.node === id)
  const loop = (plan.loops || []).find(entry => entry.trigger === id)
  const tagOf = kind => origins[kind]?.[id] === 'inherited' ? ' · Inherited' : ''
  if (origins.steps?.[id] === 'inherited' && !node && !isBuiltin(draft)) main.append(icon('lock'))
  if (skip) wrap.append(el('p', 'wf-spec wf-wrap-text wf-skipped', el('strong', '', 'Skipped' + tagOf('skips') + ' · '), skip.reason))
  if (loop) {
    wrap.append(el('p', 'wf-spec wf-wrap-text wf-loop-note', el('strong', '', 'Repair loop' + tagOf('loops') + ' · '),
      'If ' + label + ' fails, return to Build, up to ' + loop.retries + (loop.retries === 1 ? ' retry' : ' retries') + '. Ends when: ' + loopExitLabel(loop.exit)))
  }
  const place = studio.invalid?.location
  const here = place?.stage === id || (place?.edge && place.edge.split('->').includes(id))
  if (skip || loop || here) wrap.classList.add('noted')
  if (here) {
    wrap.classList.add('wf-invalid')
    const alert = el('p', 'wf-option-error wf-located', studio.invalid.message)
    alert.setAttribute('role', 'alert')
    wrap.append(alert)
  }
  return wrap
}

// Each later stage whose prerequisites differ from the saved workflow. Stages that do not change are not listed.
function effects(studio) {
  const { changes, plan } = studio
  const name = id => plan.nodes.find(node => node.id === id)?.name || title(id)
  const box = el('section', 'wf-effects', el('strong', 'caption', 'Effect on prerequisites'))
  if (studio.invalid) {
    box.append(el('p', 'wf-help', 'Fix the problem above to see how prerequisites change.'))
    return box
  }
  if (!changes.length) {
    box.append(el('p', 'wf-help', 'No stage gains or loses a prerequisite.'))
    return box
  }
  const list = el('ul', 'wf-effect-list')
  for (const change of changes) {
    const parts = []
    if (change.gained.length) parts.push('now waits for ' + change.gained.map(name).join(', '))
    if (change.lost.length) parts.push('no longer waits for ' + change.lost.map(name).join(', '))
    list.append(el('li', 'wf-effect ' + change.change, el('strong', '', name(change.stage)), ' ' + parts.join('; ')))
  }
  box.append(list)
  return box
}

function removedStages(studio) {
  const { draft, library } = studio
  const active = stages(library.catalog, draft.finish)
  const parent = draft.id === 'default' ? null : entry(library, draft.parent)?.plan
  const own = draft.removed || []
  const all = [...new Set([...(parent?.removed || []), ...own])]
    .filter(id => active.includes(id) || (own.includes(id) && !removedStageLock(library, draft, id)))
  if (!all.length) return null
  const box = el('section', 'wf-removed', el('strong', 'caption', 'Removed stages'))
  for (const id of all) {
    const lock = removedStageLock(library, draft, id)
    const label = active.includes(id) ? title(id) : title(id) + ' · Beyond ending'
    if (!lock) {
      box.append(el('div', 'between', el('span', '', label),
        button('compact', 'restore-stage', id, icon('undo'), 'Restore')))
    } else if (lock.kind === 'repository') {
      box.append(el('div', 'between', el('span', 'wf-locked', label),
        el('span', 'wf-locked', 'Set in repository configuration')))
    } else if (lock.kind === 'inherited') {
      box.append(el('div', 'between', el('span', 'wf-locked', label + ' · Inherited'),
        lock.parentId && lock.parentId !== 'default' ? button('compact', 'load', lock.parentId, icon('arrow'), 'Open parent') : null))
    } else {
      box.append(el('div', 'between', el('span', '', label)))
    }
  }
  return box
}

// Requirements kept stages lose because every stage producing their input is removed or skipped.
function droppedNotes(studio) {
  const dropped = droppedRequirements(studio.library.catalog, studio.plan)
  if (!dropped.length) return null
  return el('section', 'wf-removed wf-dropped', el('strong', 'caption', 'Requirements dropped'),
    el('ul', 'wf-effect-list', ...dropped.map(req => el('li', 'wf-effect', droppedText(req)))))
}

export function wire(studio) {
  if (studio.mode !== 'diagram' || !studio.plan) return
  const { plan } = studio
  connect(studio.root, { nodes: plan.steps.map(id => ({ id, dependencies: plan.dependencies[id] })) })
}

function templateHeader(studio) {
  const { draft, dirty } = studio
  const readOnly = draft.id === adoptPrId
  const modeTag = presetBadge(draft)
  const subtitle = [title(draft.scope), isFileBacked(studio.library, draft) ? 'File' : draft.version ? 'v' + draft.version : 'New', endings[draft.finish]].join(' · ')
  return el('section', 'wf-selected', button('wf-select', 'library', '', symbol('main', 'flow'),
    el('span', 'wf-choice-text', el('strong', '', draft.name), el('span', 'muted', subtitle)),
    modeTag ? el('span', 'wf-tag', modeTag) : null, icon('down')),
    readOnly ? null : tool('meta', isBuiltin(draft) || isFileBacked(studio.library, draft) ? 'Customize workflow' : 'Workflow settings', 'settings'),
    dirty || readOnly ? null : tool('duplicate', 'Duplicate workflow', 'copy'))
}

function diagram(studio) {
  const { plan, dirty, draft, past, future, library } = studio
  const readOnly = draft.id === adoptPrId
  const builtin = isBuiltin(draft)
  const fileBacked = isFileBacked(library, draft)
  const undo = tool('undo', 'Undo change', 'undo')
  const redo = tool('redo', 'Redo change', 'redo')
  undo.disabled = !past.length
  redo.disabled = !future.length
  const tools = readOnly ? null : el('div', 'wf-tools', undo, redo)
  const heading = el('div', 'between wf-heading', el('strong', '', 'Workflow Studio'), tools)
  const addBtn = button('compact wf-add', 'add', '', icon('plus'), 'Add node')
  if (plan.nodes.length >= library.catalog.max_nodes) {
    addBtn.disabled = true
    addBtn.title = 'This workflow has reached its node limit.'
  }
  const canContinue = canContinueDraftToDone(library, draft)
  const continuation = continuationControl(studio)
  const actions = readOnly ? null : el('div', 'wf-actions', addBtn, continuation?.button, continuation?.detail)
  const map = el('div', 'graph wf-graph', ...plan.steps.map(id => row(studio, id)))
  const info = el('div', 'wf-status', icon(dirty ? 'time' : 'check'),
    dirty ? 'Unsaved changes' : (studio.saved ? 'Saved' : plan.steps.length + ' steps'),
    el('span', 'muted', readOnly ? 'Built-in · Plan only' : builtin ? 'Built-in · Copy on edit' : fileBacked ? 'Workflow file · Copy on edit' : studio.preview ? 'Preview only' : (plan.nodes.length || 'No') + ' added'))
  const buttons = el('div', 'wf-bottom', info)
  if (dirty) {
    const apply = button('primary', 'save', '', studio.busy ? 'Validating…' : 'Save workflow', studio.busy ? null : icon('check'))
    // A draft with a broken graph stays editable but cannot be saved.
    if (studio.invalid) {
      apply.disabled = true
      apply.title = 'Fix the problem shown above before saving.'
    }
    buttons.append(apply)
  } else {
    buttons.append(button('primary', 'use', '', 'Use for new run', icon('next')))
    if (canExport(studio)) buttons.append(button('back', 'export', '', icon('file'), 'Export to repository'))
    if (!builtin && draft.scope !== 'personal') {
      buttons.append(button('back', 'extend', '', icon('branch'), 'Build on this workflow'))
    }
  }
  const note = readOnly
    ? el('p', 'wf-note wf-plan-only', 'Adopt PR is a built-in, plan-only workflow. It stops after Plan and cannot be edited or copied.')
    : builtin
      ? el('p', 'wf-note wf-builtin-note', 'Built-in workflow · Immutable. Adding a node or changing settings creates an editable copy.')
      : fileBacked
        ? el('p', 'wf-note wf-file-note', 'Set in a workflow file · Read-only here. Edit the file to change it for everyone, or make an edit to start a copy.')
        : null
  const parentLimitNote = !readOnly && draft.finish !== 'DONE' && !canContinue
    ? el('div', 'wf-note wf-parent-note',
      draft.parent && draft.parent !== 'default'
        ? el('span', '', 'The parent workflow stops before Done. Open the parent to continue without losing inherited steps.')
        : el('span', '', 'Repository policy stops before Done. Choose a repository that permits delivery in New Run.'),
      draft.parent && draft.parent !== 'default' ? button('compact', 'load', draft.parent, icon('arrow'), 'Open parent') : null)
    : null
  const area = el('div', 'wf-diagram', heading, templateHeader(studio), actions, note, parentLimitNote, map)
  if (studio.invalid) {
    const place = studio.invalid.location
    const where = place?.stage ? title(place.stage) : place?.edge ? place.edge.split('->').map(title).join(' → ') : ''
    area.insertBefore(error((where ? where + ': ' : '') + studio.invalid.message), map)
  }
  if (dirty || studio.invalid) area.append(effects(studio))
  area.append(...[removedStages(studio), droppedNotes(studio)].filter(Boolean))
  if (studio.error) {
    buttons.prepend(error(studio.error))
    if (studio.conflict) buttons.append(button('back', 'recover', '', 'Reload and keep my changes as a copy'))
  }
  return [area, buttons]
}

// Only a workflow saved on this machine has something to share: built-ins ship with Giraffe and files are shared already.
const canExport = ({ draft, library }) => draft.version > 0 && !isBuiltin(draft) && !isFileBacked(library, draft)

const destinations = {
  workflow: ['Workflow file', 'Adds this workflow to the repository’s library. Its other workflows stay the same.'],
  config: ['Repository workflow', 'Makes this the workflow every run uses by default, with everything it inherits. Replaces the workflow section of the configuration.']
}

function exportView(studio) {
  const { exporting, busy, preview, draft } = studio
  const { choices, kind, step } = exporting
  const area = el('div', 'wf-fields wf-export', el('h1', '', 'Export to repository'))
  if (step === 'saved') {
    const done = el('div', 'notice wf-export-saved', icon('check'), el('div', '',
      el('strong', '', 'Saved to ' + exporting.saved),
      el('p', '', 'Commit this file to share the workflow with your team.'),
      kind === 'config' ? el('p', '', 'New runs use it as the repository workflow. Your saved copy builds on that workflow, so running the copy would repeat its steps.')
        : el('p', '', 'The file replaces your saved copy. To change it, edit the file or copy the workflow here.')))
    done.setAttribute('role', 'status')
    area.append(done, button('primary', 'cancel-edit', '', 'Done', icon('check')))
    return area
  }
  if (!choices) {
    area.append(exporting.error ? error(exporting.error) : el('p', 'opening', 'Preparing YAML…'))
    if (exporting.error) area.append(button('compact', 'export', '', icon('refresh'), 'Try again'))
    return area
  }
  const options = el('fieldset', 'wf-links wf-destinations', el('legend', 'caption', 'Save as'))
  for (const choice of choices) {
    const [name, help] = destinations[choice.kind]
    const input = el('input', '')
    Object.assign(input, { type: 'radio', name: 'destination', value: choice.kind, checked: choice.kind === kind })
    options.append(el('label', 'wf-destination', input, el('span', '', el('strong', '', name),
      el('code', '', choice.path), el('span', 'muted', help))))
  }
  area.append(options)
  const choice = choices.find(item => item.kind === kind)
  if (choice.error) {
    area.append(error(choice.error))
    return area
  }
  const code = el('pre', 'wf-yaml', el('code', '', choice.yaml))
  code.tabIndex = 0
  code.setAttribute('aria-label', 'YAML for ' + choice.path)
  const copied = { done: ['check', 'Copied'], failed: ['close', 'Copy failed'] }[exporting.copied] || ['copy', 'Copy YAML']
  area.append(code)
  if (exporting.error) area.append(error(exporting.error))
  if (step === 'confirm') {
    const ask = el('div', 'wf-note wf-export-confirm', el('strong', '', kind === 'config' ? 'Replace the repository workflow?' : 'Add this workflow file?'),
      el('p', '', kind === 'config' ? 'This rewrites the workflow section of ' + choice.path + '. The rest of the file stays the same.'
        : 'This creates ' + choice.path + ' for “' + draft.name + '”.'),
      el('div', 'wf-buttons', button('compact', 'export-cancel', '', 'Cancel'),
        button('primary', 'export-confirm', '', busy ? 'Checking and saving…' : kind === 'config' ? 'Replace workflow' : 'Create file', busy ? null : icon('check'))))
    ask.setAttribute('role', 'group')
    area.append(ask)
    return area
  }
  const save = button('primary', 'export-save', '', 'Save to repository', icon('next'))
  save.disabled = preview
  area.append(el('div', 'wf-buttons', button('compact', 'export-copy', '', icon(copied[0]), copied[1]), save))
  if (preview) area.append(el('p', 'wf-help', 'This is a sample library, so there is no repository to save to.'))
  return area
}

function libraryList(studio) {
  const root = el('div', 'wf-fields', el('h1', '', 'Workflows'))
  root.append(el('p', 'wf-help', 'Choose a workflow to inspect, duplicate or use for a new run.'),
    button('primary', 'blank', '', icon('plus'), 'New blank workflow'))
  for (const { template: item, plan } of studio.library.entries) {
    const selected = item.id === studio.draft.id
    const modeTag = presetBadge(item)
    const label = [title(item.scope), isFileBacked(studio.library, item) ? 'File' : 'v' + item.version, plan.steps.length + ' steps'].join(' · ')
    root.append(button('wf-choice' + (selected ? ' picked' : ''), 'load', item.id, symbol('main', 'flow'),
      el('span', 'wf-choice-text', el('strong', '', item.name), el('span', 'muted', label)),
      modeTag ? el('span', 'wf-tag', modeTag) : null, icon(selected ? 'check' : 'arrow')))
  }
  return root
}

const error = text => {
  const alert = el('div', 'notice failed', text)
  alert.setAttribute('role', 'alert')
  return alert
}

function editor(studio) {
  const { mode, editing, selected, library, draft } = studio
  const readOnly = draft.id === adoptPrId
  const meta = mode === 'meta'
  const core = mode === 'core'
  const flow = mode === 'flow'
  const heading = meta ? (editing.version ? 'Workflow settings' : 'New workflow') :
    flow ? 'Connections · ' + stageName(studio.plan, selected) :
    core ? title(selected) : kinds[editing.kind][0]
  const form = el('form', 'wf-editor', el('h1', '', heading),
    meta ? metadata(studio) : flow ? flowFields(studio) : core ? coreFields(studio) : nodeFields(studio))
  if (studio.error && !studio.optionError) form.append(error(studio.error))
  const cancel = button('compact', 'cancel-edit', '', 'Cancel')
  const confirm = el('button', 'primary', mode === 'node' && !selected ? 'Add node' : 'Apply changes', icon('check'))
  confirm.type = 'submit'
  const controls = el('div', 'wf-buttons', cancel, confirm)
  if (mode === 'node' && selected) controls.prepend(tool('remove', 'Remove node', 'trash'))
  if (mode === 'core' && draft.id !== 'default' && draft.settings[selected]) controls.prepend(tool('reset', 'Reset custom settings', 'undo'))
  const fixed = mode === 'node' && studio.locked || (core || flow) && (readOnly || (core && !declared(library.catalog, selected).length))
  if (!fixed) form.append(controls)
  if (core && !readOnly) {
    const insertBtn = button('back wf-before', 'insert', selected, icon('plus'), 'Insert before ' + title(selected))
    if (studio.plan.nodes.length >= library.catalog.max_nodes) {
      insertBtn.disabled = true
      insertBtn.title = 'This workflow has reached its node limit.'
    }
    form.append(insertBtn)
  }
  return form
}

export function drawStudio(studio) {
  const { root, mode, draft, library } = studio
  const back = button('back', 'studio-back', '', icon('back'), mode === 'diagram' ? studio.returnLabel : 'Workflow Studio')
  const top = el('div', 'wf-top', back, el('span', 'muted', studio.preview ? 'Sample library' : studio.repository))
  let contents
  switch (mode) {
    case 'diagram': contents = diagram(studio); break
    case 'export': contents = [exportView(studio)]; break
    case 'library': contents = [libraryList(studio)]; break
    case 'picker': {
      const continuation = !studio.target && !studio.invalid ? continuationControl(studio) : null
      const continueCard = continuation ? el('div', 'wf-continue-card', continuation.button, continuation.detail) : null
      contents = [el('div', 'wf-fields', el('h1', '', 'Add node'),
        el('p', 'wf-help', studio.target ? 'Before ' + title(studio.target) : 'Choose a node to insert into ' + draft.name + '.'),
        isBuiltin(draft) || isFileBacked(library, draft) ? el('p', 'wf-note', 'Adding a node creates an editable copy of ' + draft.name + '.') : null,
        picker(studio), continueCard)]
      break
    }
    case 'discard': contents = [el('div', 'wf-fields', el('h1', '', 'Discard changes?'), el('p', 'wf-help', 'This draft has not been saved.'),
      button('primary', 'cancel-edit', '', 'Keep editing'), button('back', 'discard', '', 'Discard changes'))]; break
    case 'error': contents = [error(studio.error), button('compact', 'retry-load', '', 'Try again')]; break
    case 'loading': contents = [el('p', 'opening', 'Reading workflows…')]; break
    default: contents = [editor(studio)]
  }
  root.replaceChildren(top, ...contents)
  if (studio.busy) root.querySelectorAll('button,input,select,textarea').forEach(field => { field.disabled = true })
  wire(studio)
}
