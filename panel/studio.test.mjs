import test from 'node:test'
import assert from 'node:assert/strict'
import { reuseFrom, settingsFrom } from './studio-fields.mjs'
import { adoptPrId, allowedPlacements, canContinueDraftToDone, canRestoreStage, combine, continuationPreview, continueDraftToDone, declared, defaultPlacement, defaultSkip, draftToDoneAddedStages, droppedRequirements, duplicate, entry, isBuiltin, isLossyReparent, layout, locate, optionState, prerequisiteChanges, prune, removedStageLock, restoreStage, sampleLibrary, saveSample, writable } from './studio-model.mjs'
import { Studio } from './studio.mjs'
import { drawStudio } from './studio-view.mjs'

const child = (library, id, scope, parent, settings) =>
  ({ ...entry(library, 'default').template, id, name: id, scope, parent, version: 0, finish: 'DONE', settings, nodes: [] })

test('declarations decide which options a node offers', () => {
  const { catalog } = sampleLibrary()
  assert.deepEqual(declared(catalog, 'PLAN').map(d => d.key), ['prompt', 'model', 'budget', 'required_sections', 'output_format', 'tools'])
  assert.deepEqual(declared(catalog, 'DESC-SYNC').map(d => d.key), ['prompt', 'attach_proof', 'evidence_sources', 'proof_format', 'tools'])
  assert.deepEqual(declared(catalog, 'DONE'), [])
})

test('one merge mechanism serves different nodes and refuses weakening', () => {
  assert.deepEqual(combine('PLAN', 'required_sections', 'union', ['Rollback'], ['Migration']), ['Rollback', 'Migration'])
  assert.equal(combine('DESC-SYNC', 'attach_proof', 'or', false, true), true)
  assert.throws(() => combine('DESC-SYNC', 'attach_proof', 'or', true, false), /cannot be weakened/)
  assert.throws(() => combine('PLAN', 'required_sections', 'union', ['Rollback'], []), /removes inherited/)
  assert.throws(() => combine('PLAN', 'budget', 'cap', 1, 2), /raises the inherited limit/)
})

test('layout rejects undeclared options and weakened overrides', () => {
  let library = sampleLibrary()
  const project = child(library, 'proj', 'project', 'default', { PLAN: { required_sections: ['Rollback'] } })
  library = saveSample(library, project)
  const personal = child(library, 'me', 'personal', 'proj', { PLAN: { required_sections: ['Migration'] } })
  assert.deepEqual(layout(library, personal).settings.PLAN.required_sections, ['Rollback', 'Migration'])
  assert.throws(() => layout(library, { ...personal, settings: { PLAN: { required_sections: [] } } }), /removes inherited/)
  assert.throws(() => layout(library, { ...personal, settings: { DONE: { prompt: 'x' } } }), /DONE prompt cannot be customized/)
})

test('option state reports the inherited value and where it came from', () => {
  let library = sampleLibrary()
  library = saveSample(library, child(library, 'proj', 'project', 'default', { 'DESC-SYNC': { attach_proof: true } }))
  const personal = child(library, 'me', 'personal', 'proj', {})
  const decl = declared(library.catalog, 'DESC-SYNC').find(d => d.key === 'attach_proof')
  const state = optionState(library, personal, decl, undefined)
  assert.equal(state.effective, true)
  assert.deepEqual(state.origins, [{ scope: 'project', name: 'proj' }])
  const sourcesDecl = declared(library.catalog, 'DESC-SYNC').find(d => d.key === 'evidence_sources')
  const sourcesState = optionState(library, personal, sourcesDecl, undefined)
  assert.deepEqual(sourcesState.effective, ['verification', 'validation', 'browser_review'])
  assert.deepEqual(sourcesState.origins, [{ scope: 'project', name: 'proj' }])
})

test('the editor never reads or reuses an option a node did not declare', () => {
  let library = sampleLibrary()
  const decls = declared(library.catalog, 'DESC-SYNC')
  const data = new Map([['opt:attach_proof', 'on'], ['opt:proof_format', 'checklist'], ['opt:model', 'opus'], ['opt:allowed_tools', 'x']])
  const multi = new Map([['opt:evidence_sources', ['verification', 'validation']]])
  const read = settingsFrom({
    get: name => (data.has(name) ? data.get(name) : null),
    getAll: name => multi.get(name) || []
  }, decls)
  assert.equal(read.attach_proof, true)
  assert.equal(read.proof_format, 'checklist')
  assert.deepEqual(read.evidence_sources, ['verification', 'validation'])
  assert.ok(Object.keys(read).every(key => decls.some(d => d.key === key)))
  assert.equal(read.model, undefined)
  assert.equal(read.allowed_tools, undefined)
  library = saveSample(library, child(library, 'proj', 'project', 'default',
    { PLAN: { model: 'opus', required_sections: ['Rollback'] }, 'DESC-SYNC': { attach_proof: true } }))
  const studio = { library, draft: child(library, 'me', 'personal', 'proj', {}) }
  const carried = reuseFrom(studio, 'DESC-SYNC', 'proj|PLAN')
  assert.deepEqual(carried, {})
  assert.deepEqual(reuseFrom(studio, 'PLAN', 'proj|PLAN'), { model: 'opus', required_sections: ['Rollback'] })
})

const flow = (library, extra, id = 'me', parent = 'default') => ({ ...child(library, id, 'personal', parent, {}), finish: 'PUBLISH', ...extra })
const refused = (library, draft) => { try { layout(library, draft) } catch (error) { return error } return null }
const loop = { trigger: 'VERIFY', target: 'BUILD', exit: 'checks_pass', retries: 2 }

test('connections add prerequisites and the preview names only the stages that change', () => {
  const library = sampleLibrary()
  const draft = flow(library, { edges: [{ from: 'INVESTIGATE', to: 'WORKTREE' }] })
  const plan = layout(library, draft)
  assert.deepEqual(plan.dependencies.WORKTREE, ['TRIAGE', 'INVESTIGATE'])
  assert.deepEqual(prerequisiteChanges(library, draft, plan), [{ stage: 'WORKTREE', change: 'gained', gained: ['INVESTIGATE'], lost: [] }])
  assert.deepEqual(prerequisiteChanges(library, flow(library, {}), layout(library, flow(library, {}))), [])
})

test('branches and joins are drawn from several connections', () => {
  const library = sampleLibrary()
  const plan = layout(library, flow(library, { edges: [{ from: 'VERIFY', to: 'PUBLISH' }, { from: 'REPRODUCE', to: 'PUBLISH' }] }))
  assert.deepEqual(plan.dependencies.PUBLISH, ['VERIFY', 'REPRODUCE'])
  assert.equal(plan.origins.edges.find(edge => edge.from === 'REPRODUCE' && edge.to === 'PUBLISH').origin, 'own')
})

test('a bad graph is refused with the place it breaks', () => {
  const library = sampleLibrary()
  const own = edges => refused(library, flow(library, { edges }))
  assert.deepEqual(own([{ from: 'BUILD', to: 'PLAN' }]).location, { stage: 'PLAN' })
  assert.match(own([{ from: 'BUILD', to: 'PLAN' }]).message, /form a cycle/)
  assert.deepEqual(own([{ from: 'BUILD', to: 'BUILD' }]).location, { edge: 'BUILD->BUILD' })
  assert.deepEqual(own([{ from: 'NOPE', to: 'PLAN' }]).location, { edge: 'NOPE->PLAN' })
  assert.ok(own([{ from: 'BUILD', to: 'BUILD' }]).graph)
})

test('conditional gates reach the end of the workflow and their loops have a path to completion', () => {
  const library = sampleLibrary()
  const done = extra => ({ ...flow(library, extra), finish: 'DONE' })
  assert.ok(layout(library, done({ edges: [{ from: 'INVESTIGATE', to: 'WORKTREE' }] })))
  assert.ok(layout(library, done({ removed: ['REPRODUCE'] })))
  assert.ok(layout(library, done({ loops: [{ ...loop, trigger: 'VALIDATE' }] })))
})

test('any stage but the ending can be removed or skipped, and the requirements it drops are listed', () => {
  const library = sampleLibrary()
  const done = extra => flow(library, { finish: 'DONE', ...extra })
  for (const node of ['VERIFY', 'BUILD', 'PUBLISH', 'VALIDATE']) {
    assert.equal(refused(library, done({ skips: [{ node, reason: 'x' }] })), null, node)
    assert.equal(refused(library, done({ removed: [node] })), null, node)
  }
  assert.match(refused(library, done({ skips: [{ node: 'DONE', reason: 'x' }] })).message, /DONE is where this workflow ends/)
  assert.match(refused(library, done({ removed: ['DONE'] })).message, /DONE is where this workflow ends/)
  const plan = layout(library, done({ removed: ['VERIFY'], skips: [{ node: 'CI-WATCH', reason: 'No CI' }] }))
  assert.deepEqual(droppedRequirements(library.catalog, plan).map(req => req.stage + ' ' + req.family).sort(),
    ['DONE ci_result', 'DONE verification', 'PUBLISH verification'])
  assert.match(refused(library, done({ skips: [{ node: 'INVESTIGATE', reason: '' }] })).message, /needs a reason/)
})

test('a loop needs a target, an exit condition and a finite positive retry budget', () => {
  const library = sampleLibrary()
  const plan = layout(library, flow(library, { loops: [loop] }))
  assert.deepEqual(plan.loops, [loop])
  for (const retries of [0, -1, 2.5, 'three', null, undefined]) {
    assert.match(refused(library, flow(library, { loops: [{ ...loop, retries }] })).message, /whole number above zero/, String(retries))
  }
  assert.match(refused(library, flow(library, { loops: [{ ...loop, exit: ' ' }] })).message, /needs an exit condition/)
  assert.match(refused(library, flow(library, { loops: [{ ...loop, target: 'PLAN' }] })).message, /must return to BUILD/)
  assert.match(refused(library, flow(library, { loops: [{ ...loop, trigger: 'PLAN' }] })).message, /runs before BUILD/)
  assert.match(refused(library, flow(library, { loops: [loop, { ...loop, retries: 1 }] })).message, /at most one loop per trigger/)
  assert.match(refused(library, { ...flow(library, { loops: [{ ...loop, trigger: 'PUBLISH' }] }), finish: 'VERIFY' }).message, /removed from this workflow|no path to completion/)
})

test('a child keeps its parent’s loops and skips and cannot loosen them', () => {
  let library = sampleLibrary()
  library = saveSample(library, { ...flow(library, { settings: { INVESTIGATE: { enabled: true } }, loops: [loop], skips: [{ node: 'REVIEW-APP', reason: 'No UI' }] }, 'proj'), scope: 'project', finish: 'DONE' })
  const mine = { ...flow(library, {}, 'mine', 'proj'), finish: 'DONE' }
  const plan = layout(library, mine)
  assert.deepEqual(plan.loops, [loop])
  assert.equal(plan.origins.loops.VERIFY, 'inherited')
  assert.equal(plan.origins.skips['REVIEW-APP'], 'inherited')
  assert.match(refused(library, { ...mine, loops: [{ ...loop, retries: 3 }] }).message, /cannot raise its inherited retry budget/)
  assert.match(refused(library, { ...mine, loops: [{ ...loop, exit: 'no_open_findings' }] }).message, /cannot be rerouted or reworded/)
  assert.equal(layout(library, { ...mine, loops: [{ ...loop, retries: 1 }] }).loops[0].retries, 1)
  assert.match(refused(library, { ...mine, finish: 'PUBLISH', removed: ['INVESTIGATE'] }).message, /inherited from the parent workflow/)
  assert.match(refused(library, { ...mine, finish: 'PUBLISH', skips: [{ node: 'INVESTIGATE', reason: 'Try to skip parent stage' }] }).message, /inherited from the parent workflow and cannot be skipped/)
})

test('copies of a built-in or an extended workflow do not restate inherited graph edits', () => {
  const library = sampleLibrary()
  const parent = { ...flow(library, { edges: [{ from: 'INVESTIGATE', to: 'WORKTREE' }], skips: [{ node: 'INVESTIGATE', reason: 'x' }] }), finish: 'PUBLISH' }
  const extended = duplicate(parent, true)
  assert.equal(extended.edges, undefined)
  assert.equal(extended.skips, undefined)
  assert.deepEqual(duplicate(parent).edges, parent.edges)
  assert.deepEqual(prune({ ...parent, edges: [{ from: 'INVESTIGATE', to: 'WORKTREE' }], skips: [{ node: 'INVESTIGATE', reason: 'x' }] }, 'INVESTIGATE').edges, undefined)
})

test('editing a file-backed workflow starts a copy that keeps its content, while a saved one is edited in place', () => {
  let library = sampleLibrary()
  const file = child(library, 'quick', 'repository', 'default', { PLAN: { budget: 1 } })
  library = saveSample(library, file)
  assert.equal(writable(library, file).id, 'quick')
  entry(library, 'quick').read_only = true
  const draft = writable(library, file)
  assert.notEqual(draft.id, 'quick')
  assert.deepEqual([draft.version, draft.parent, draft.settings], [0, 'default', file.settings])
  assert.equal(writable(library, draft).id, draft.id)
})

test('duplicating the built-in default workflow keeps optional stages own while a custom parent marks its stages inherited', () => {
  let library = sampleLibrary()
  const copy = { ...duplicate(library.entries[0].template, true), id: 'my-default', name: 'My default', scope: 'personal' }
  const directPlan = layout(library, copy)
  assert.equal(directPlan.origins.steps.REPRODUCE, 'own')
  assert.equal(directPlan.origins.steps.INVESTIGATE, 'own')
  assert.ok(!layout(library, { ...copy, removed: ['REPRODUCE'] }).steps.includes('REPRODUCE'))

  library = saveSample(library, { ...flow(library, {}, 'team'), scope: 'project', finish: 'DONE' })
  const childPlan = layout(library, { ...flow(library, {}, 'mine', 'team'), finish: 'DONE' })
  assert.equal(childPlan.origins.steps.REPRODUCE, 'inherited')
  assert.equal(childPlan.origins.steps.INVESTIGATE, 'inherited')
})

test('declining a step survives editing its other options, and a skip replacing the default one is the child’s own', () => {
  const library = sampleLibrary()
  const decls = library.catalog.declarations.filter(d => d.node === 'INVESTIGATE')
  const form = values => new Map(Object.entries(values).map(([key, value]) => ['opt:' + key, value]))
  const read = values => { const data = form(values); return settingsFrom({ get: key => data.get(key) ?? null }, decls) }
  assert.deepEqual(read({ enabled: 'false', prompt: 'Later' }), { enabled: false, prompt: 'Later' })
  assert.deepEqual(read({ enabled: 'true' }), { enabled: true })
  assert.deepEqual(read({ enabled: '' }), {})
  const skips = [{ node: 'INVESTIGATE', reason: 'Research complete' }]
  const plan = layout(library, flow(library, { skips, settings: { INVESTIGATE: { enabled: true } } }))
  assert.equal(plan.origins.skips.INVESTIGATE, 'own')
  assert.deepEqual(plan.skips, skips)
})

test('a configured model asks for the step, and declining it gives the skip the engine writes', () => {
  const library = sampleLibrary()
  library.catalog.default_skips[0].requested = true
  assert.equal(layout(library, flow(library, {})).skips, undefined)
  const plan = layout(library, flow(library, { settings: { INVESTIGATE: { enabled: false } } }))
  assert.deepEqual(plan.skips, [{ node: 'INVESTIGATE', reason: 'PLAN researches the repository itself' }])
  assert.ok(defaultSkip(library.catalog, plan.skips[0]))
})

test('server messages are located to the offending option', () => {
  const { catalog } = sampleLibrary()
  assert.deepEqual(locate(catalog, 'PLAN required_sections cannot be weakened: the override removes x.'), { node: 'PLAN', key: 'required_sections' })
  assert.equal(locate(catalog, 'Enter a workflow name.'), null)
})

test('project presets and Adopt PR are built in with validated project mode and PR #60 skip compatibility', () => {
  const library = sampleLibrary()
  for (const [id, mode] of [['giraffe-project-prototype', 'prototype'], ['giraffe-project-stack', 'stack']]) {
    const template = entry(library, id).template
    assert.equal(template.project_mode, mode)
    assert.equal(isBuiltin(template), true)
    const copy = layout(library, duplicate(template))
    assert.equal(copy.project_mode, mode)
    assert.deepEqual(copy.settings, template.settings)
    const withSkip = layout(library, { ...duplicate(template), skips: [{ node: 'REPRODUCE', reason: 'Not needed for preset' }] })
    assert.equal(withSkip.project_mode, mode)
    assert.equal(withSkip.skips[0].node, 'REPRODUCE')
    const extended = layout(library, duplicate(template, true))
    assert.equal(extended.project_mode, mode)
    assert.throws(() => layout(library, { ...duplicate(template), finish: 'PUBLISH' }), /Project workflows must finish with delivery/)
    assert.throws(() => layout(library, { ...duplicate(template, true), project_mode: mode === 'stack' ? 'prototype' : 'stack' }), /cannot change its project mode/)
  }
  const adopt = entry(library, adoptPrId).template
  assert.equal(adopt.finish, 'PLAN')
  assert.equal(isBuiltin(adopt), true)
  assert.throws(() => saveSample(library, adopt), /Copy a built-in workflow/)
})

test('custom nodes and cross-stage links build a graph alongside PR #60 skips and reject conditional stage links', () => {
  const library = sampleLibrary()
  const intake = { id: 'w-intake', kind: 'custom', name: 'Intake notes', before: 'PLAN', after: [], prompt: 'Summarize constraints.' }
  const release = { id: 'w-release', kind: 'custom', name: 'Release note', before: 'VERIFY', after: ['w-intake'], prompt: 'Note risks.' }
  const draft = { ...entry(library, 'default').template, id: 'team-graph', name: 'Team graph', scope: 'personal', version: 0,
    finish: 'PUBLISH', nodes: [intake, release], skips: [{ node: 'REPRODUCE', reason: 'Feature work' }] }
  const plan = layout(library, draft)
  assert.deepEqual(plan.dependencies['w-release'], ['w-intake'])
  assert.deepEqual(plan.dependencies.PLAN, ['w-intake'])
  assert.ok(plan.steps.indexOf('w-intake') < plan.steps.indexOf('PLAN'))
  assert.ok(plan.steps.indexOf('w-release') < plan.steps.indexOf('VERIFY'))
  assert.equal(plan.skips[0].node, 'REPRODUCE')
  const approval = { id: 'w-approval', kind: 'approval', name: 'Approve', before: 'VALIDATE', after: [], prompt: 'Approve?' }
  const gated = { ...draft, id: 'gated', finish: 'DONE', skips: [], nodes: [approval, { ...release, before: 'DONE', after: ['w-approval'] }] }
  assert.throws(() => layout(library, gated), /conditional stage/)
})

test('valid node placement picks supported stages and rejects unsupported placements', () => {
  const library = sampleLibrary()
  const donePlan = entry(library, 'default').plan
  assert.equal(defaultPlacement(library.catalog, donePlan, 'review'), 'PUBLISH')
  assert.equal(defaultPlacement(library.catalog, donePlan, 'tool'), 'PUBLISH')
  assert.equal(defaultPlacement(library.catalog, donePlan, 'approval'), 'DONE')
  assert.equal(defaultPlacement(library.catalog, donePlan, 'review', 'DONE'), 'PUBLISH')
  assert.deepEqual(allowedPlacements({ ...library.catalog, checks: [] }, donePlan, 'check'), [])
  const bad = { ...duplicate(entry(library, 'default').template), id: 'bad-place',
    nodes: [{ id: 'w-rev', kind: 'review', name: 'Late review', before: 'DONE', after: [], prompt: 'Review' }] }
  assert.throws(() => layout(library, bad), /supported step/)
})

test('built-ins copy on edit except Adopt PR which is explicitly plan-only and uncopiable', () => {
  const library = sampleLibrary()
  const draftPr = entry(library, 'giraffe-draft-pr').template
  const editable = duplicate(draftPr)
  assert.equal(isBuiltin(draftPr), true)
  assert.equal(isBuiltin(editable), false)
  assert.equal(editable.parent, 'default')
  assert.equal(editable.version, 0)
  const adopt = entry(library, adoptPrId).template
  assert.equal(adopt.finish, 'PLAN')
  assert.equal(canContinueDraftToDone(library, adopt), false)
  assert.throws(() => duplicate(adopt), /plan-only/)
  assert.throws(() => continueDraftToDone(library, adopt), /plan-only/)
  assert.throws(() => restoreStage(adopt, 'REPRODUCE'), /plan-only/)
})

test('continuing a stored Draft PR override preserves its pre-Publish approval', () => {
  const library = sampleLibrary()
  const approval = { id: 'w-publish-gate', name: 'Publish gate', kind: 'approval', before: 'PUBLISH', after: [], prompt: 'Approve publishing?' }
  const override = { ...entry(library, 'giraffe-draft-pr').template, nodes: [approval], removed: ['REPRODUCE'] }
  const continued = continueDraftToDone(library, override)
  const plan = layout(library, continued)
  assert.deepEqual(plan.nodes.filter(node => node.id === approval.id), [approval])
  assert.equal(plan.dependencies.PUBLISH.filter(id => id === approval.id).length, 1)
  assert.ok(!plan.steps.includes('REPRODUCE'))
})

test('continuing Draft PR to Done adds exact CI Watch and Bot Feedback stages and allows restoring removed stages', () => {
  const library = sampleLibrary()
  const draftPr = entry(library, 'giraffe-draft-pr').template
  assert.equal(canContinueDraftToDone(library, draftPr), true)
  const continued = continueDraftToDone(library, draftPr)
  assert.equal(isBuiltin(continued), false)
  assert.equal(continued.finish, 'DONE')
  const plan = layout(library, continued)
  const before = entry(library, 'giraffe-draft-pr').plan.steps
  const added = plan.steps.filter(id => !before.includes(id))
  assert.deepEqual(added, [...draftToDoneAddedStages, 'VALIDATE', 'REVIEW-APP', 'DESC-SYNC', 'DONE'])
  const shortened = { ...duplicate(draftPr), removed: ['REPRODUCE'] }
  const withRemoval = continueDraftToDone(library, shortened)
  assert.deepEqual(withRemoval.removed, ['REPRODUCE'])
  const restored = restoreStage(withRemoval, 'REPRODUCE')
  assert.ok(layout(library, restored).steps.includes('REPRODUCE'))
})

test('lossy reparenting is blocked while additive reparenting is allowed', () => {
  let library = sampleLibrary()
  const project = child(library, 'proj', 'project', 'default', { PLAN: { required_sections: ['Rollback'] } })
  library = saveSample(library, project)
  const other = child(library, 'other', 'project', 'default', {})
  library = saveSample(library, other)
  const personal = child(library, 'me', 'personal', 'proj', {})
  library = saveSample(library, personal)

  assert.equal(isLossyReparent(library, 'default', 'proj'), false)
  assert.equal(isLossyReparent(library, 'proj', 'proj'), false)
  assert.equal(isLossyReparent(library, 'proj', 'default'), true)
  assert.equal(isLossyReparent(library, 'proj', 'other'), true)
  assert.throws(() => saveSample(library, { ...entry(library, 'me').template, parent: 'default' }), /Cannot change parent away from proj/)

  const draftParentApproval = makeApproval('w-draft-pub-approval', 'Draft publish signoff', 'PUBLISH')
  const draftParent = { ...child(library, 'draft-proj', 'project', 'default', {}), finish: 'PUBLISH', nodes: [draftParentApproval] }
  library = saveSample(library, draftParent)
  const draftChild = { ...child(library, 'draft-me', 'personal', 'draft-proj', {}), finish: 'PUBLISH' }
  assert.equal(canContinueDraftToDone(library, draftChild), false)
  assert.throws(() => continueDraftToDone(library, draftChild), /stops before Done/)
  assert.throws(() => layout(library, { ...draftChild, finish: 'DONE' }), /parent workflow stops earlier/)
  assert.equal(draftChild.parent, 'draft-proj')
  const draftChildPlan = layout(library, draftChild)
  assert.ok(draftChildPlan.steps.includes('w-draft-pub-approval'))
  assert.equal(draftChildPlan.origins.nodes['w-draft-pub-approval'], 'inherited')
})

function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const matchesOne = (node, sel) => {
    if (!node || node.text !== undefined) return false
    let rest = sel.trim()
    const tagMatch = rest.match(/^([a-z][a-z0-9-]*)/i)
    if (tagMatch) {
      if (node.tag !== tagMatch[1].toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    for (const [, cls] of rest.matchAll(/\.([a-z0-9_-]+)/gi)) {
      if (!String(node.className || '').split(/\s+/).includes(cls)) return false
    }
    for (const [, attr, val] of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const actual = attr.startsWith('data-')
        ? node.dataset[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
        : node.attributes[attr]
      if (actual === undefined) return false
      if (val !== undefined && String(actual) !== val) return false
    }
    return true
  }
  const matches = (node, selector) => selector.split(',').some(part => matchesOne(node, part))
  const walk = (node, acc = []) => {
    if (!node || node.text !== undefined) return acc
    acc.push(node)
    for (const item of node.children || []) walk(item, acc)
    return acc
  }
  const textOf = node => node.text ?? (node.children || []).map(textOf).join('')
  const makeNode = tag => {
    const node = {
      tag: tag.toLowerCase(),
      className: '',
      dataset: {},
      style: {},
      attributes: {},
      children: [],
      parentNode: null,
      disabled: false,
      hidden: false,
      offsetTop: 0,
      offsetHeight: 38,
      get childNodes() { return this.children },
      get firstElementChild() { return this.children.find(c => c.text === undefined) || null },
      get textContent() { return textOf(this) },
      set textContent(value) { this.children = value === '' ? [] : [{ text: String(value) }] },
      classList: {
        add(...names) {
          const set = new Set(String(node.className || '').split(/\s+/).filter(Boolean))
          for (const name of names) set.add(name)
          node.className = [...set].join(' ')
        },
        contains(name) { return String(node.className || '').split(/\s+/).includes(name) }
      },
      append(...items) {
        for (const item of items) {
          if (item == null || item === false) continue
          const child = typeof item === 'object' ? item : { text: String(item) }
          if (child.text === undefined) child.parentNode = this
          this.children.push(child)
        }
      },
      prepend(...items) {
        const added = []
        for (const item of items) {
          if (item == null || item === false) continue
          const child = typeof item === 'object' ? item : { text: String(item) }
          if (child.text === undefined) child.parentNode = this
          added.push(child)
        }
        this.children.unshift(...added)
      },
      insertBefore(item, ref) {
        if (item == null || item === false) return
        const child = typeof item === 'object' ? item : { text: String(item) }
        if (child.text === undefined) child.parentNode = this
        const idx = this.children.indexOf(ref)
        if (idx < 0) this.children.push(child)
        else this.children.splice(idx, 0, child)
      },
      replaceChildren(...items) {
        this.children = []
        this.append(...items)
      },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter(c => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      querySelectorAll(sel) { return walk(this).slice(1).filter(n => matches(n, sel)) },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
    }
    return node
  }
  globalThis.document = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag)
  }
  try { return fn({ makeNode, textOf, walk }) } finally { globalThis.document = prevDoc }
}

function libraryWithDefault(patch) {
  const base = sampleLibrary()
  const nextDefault = { ...entry(base, 'default').template, ...patch }
  const result = { catalog: base.catalog, entries: [] }
  for (const { template } of base.entries) {
    const form = template.id === 'default' ? nextDefault : template
    try { result.entries.push({ template: form, plan: layout(result, form) }) } catch { /* skip presets incompatible with repo policy */ }
  }
  return result
}

const makeApproval = (id, name, before) => ({ id, kind: 'approval', name, before, after: [], prompt: 'Approve ' + name + '?' })
const makeCustom = (index, before = 'PUBLISH') => ({ id: 'w-node-' + index, kind: 'custom', name: 'Step ' + index, before, after: [], prompt: 'Check ' + index })

function renderStudio(makeNode, library, draft, overrides = {}) {
  const root = makeNode('div')
  const plan = overrides.plan || layout(library, draft)
  const studio = {
    root, library, draft, plan, mode: 'diagram', dirty: false, busy: false, preview: true,
    past: [], future: [], changes: [], invalid: null, error: null, conflict: false, saved: false,
    returnLabel: 'Back', repository: 'example/app', ...overrides
  }
  drawStudio(studio)
  return root
}

test('guarded continuation preview disables invalid expansions in diagram and picker', () => {
  // Valid expansion on Draft PR stays enabled and lists added stages.
  const base = sampleLibrary()
  const draftPr = entry(base, 'giraffe-draft-pr').template
  const draftPrPlan = entry(base, 'giraffe-draft-pr').plan
  const okPreview = continuationPreview(base, draftPr, draftPrPlan)
  assert.equal(okPreview.ok, true)
  assert.deepEqual(okPreview.added, [...draftToDoneAddedStages, 'VALIDATE', 'REVIEW-APP', 'DESC-SYNC', 'DONE'])

  // Parent has an inherited approval before DONE; child has max_nodes own nodes before PUBLISH.
  let library = sampleLibrary()
  const doneApproval = makeApproval('w-done-approval', 'Release signoff', 'DONE')
  library = saveSample(library, { ...child(library, 'team', 'project', 'default', {}), finish: 'DONE', nodes: [doneApproval] })
  const maxOwn = Array.from({ length: library.catalog.max_nodes }, (_, i) => makeCustom(i))
  const fullChild = { ...child(library, 'mine', 'personal', 'team', {}), finish: 'PUBLISH', nodes: maxOwn }
  const fullPlan = layout(library, fullChild)
  assert.equal(fullPlan.nodes.length, library.catalog.max_nodes)
  assert.equal(canContinueDraftToDone(library, fullChild), true)

  const overLimit = continuationPreview(library, fullChild, fullPlan)
  assert.equal(overLimit.ok, false)
  assert.match(overLimit.error, /node limit/)
  assert.throws(() => continueDraftToDone(library, fullChild), /node limit/)

  withFakeDom(({ makeNode, textOf }) => {
    const okRoot = renderStudio(makeNode, base, draftPr, { plan: draftPrPlan })
    const okBtn = okRoot.querySelector('.wf-continue')
    assert.equal(okBtn.disabled, false)
    assert.match(textOf(okRoot), /Adds CI watch, Bot feedback/)

    for (const mode of ['diagram', 'picker']) {
      const limitRoot = renderStudio(makeNode, library, fullChild, { plan: fullPlan, mode })
      const btn = limitRoot.querySelector('.wf-continue')
      assert.ok(btn, 'Continue button renders in ' + mode)
      assert.equal(btn.disabled, true, 'invalid expansion disables Continue in ' + mode)
      assert.match(btn.title, /node limit/)
      assert.match(textOf(limitRoot), /node limit/)
      assert.equal(limitRoot.querySelector('.wf-parent-note'), null)

    }

    const brokenRoot = renderStudio(makeNode, base, draftPr, { plan: draftPrPlan, invalid: { message: 'Broken graph' } })
    const brokenBtn = brokenRoot.querySelector('.wf-continue')
    assert.equal(brokenBtn.disabled, true)
  })
})

test('repository-policy removal is locked in model as well as view', () => {
  let library = libraryWithDefault({ removed: ['REPRODUCE'] })
  const repoDefault = entry(library, 'default').template
  library = saveSample(library, { ...child(library, 'proj', 'project', 'default', {}), finish: 'DONE', removed: ['INVESTIGATE'] })
  const grandchild = child(library, 'me', 'personal', 'proj', {})
  const editable = { ...child(library, 'own', 'personal', 'default', {}), removed: ['VALIDATE'] }

  // Repository-policy removal is locked on default (with or without library) and on every descendant.
  assert.equal(removedStageLock(library, repoDefault, 'REPRODUCE').kind, 'repository')
  assert.equal(canRestoreStage(library, repoDefault, 'REPRODUCE'), false)
  assert.throws(() => restoreStage(repoDefault, 'REPRODUCE'), /repository policy/)
  assert.throws(() => restoreStage(repoDefault, 'REPRODUCE', library), /repository policy/)

  assert.equal(removedStageLock(library, grandchild, 'REPRODUCE').kind, 'repository')
  assert.equal(canRestoreStage(library, grandchild, 'REPRODUCE'), false)
  assert.throws(() => restoreStage(grandchild, 'REPRODUCE', library), /repository policy/)

  // Parent-inherited removal is locked as inherited; own removal stays restorable.
  assert.equal(removedStageLock(library, grandchild, 'INVESTIGATE').kind, 'inherited')
  assert.equal(canRestoreStage(library, grandchild, 'INVESTIGATE'), false)
  assert.throws(() => restoreStage(grandchild, 'INVESTIGATE', library), /inherited as removed/)

  assert.equal(canRestoreStage(library, editable, 'VALIDATE'), true)
  const restored = restoreStage(editable, 'VALIDATE', library)
  const restoredPlan = layout(library, restored)
  assert.ok(restoredPlan.steps.includes('VALIDATE'))
  assert.ok(!restoredPlan.steps.includes('REPRODUCE'))

  withFakeDom(({ makeNode, textOf }) => {
    const defaultRoot = renderStudio(makeNode, library, repoDefault)
    const defaultRemoved = defaultRoot.querySelector('.wf-removed')
    assert.match(textOf(defaultRemoved), /Reproduce/)
    assert.match(textOf(defaultRemoved), /Set in repository configuration/)
    assert.equal(defaultRemoved.querySelector('[data-action="restore-stage"]'), null)

    const childRoot = renderStudio(makeNode, library, grandchild)
    const rows = childRoot.querySelector('.wf-removed').querySelectorAll('.between')
    const rowFor = label => rows.find(r => textOf(r).includes(label))
    const repoRow = rowFor('Reproduce')
    assert.match(textOf(repoRow), /Set in repository configuration/)
    assert.equal(repoRow.querySelector('[data-action="restore-stage"]'), null)
    assert.equal(repoRow.querySelector('[data-action="load"]'), null)

    const parentRow = rowFor('Investigate')
    assert.match(textOf(parentRow), /Inherited/)
    assert.equal(parentRow.querySelector('[data-action="restore-stage"]'), null)
    assert.equal(parentRow.querySelector('[data-action="load"]').dataset.value, 'proj')

    const editableRoot = renderStudio(makeNode, library, editable)
    assert.equal(editableRoot.querySelector('.wf-removed').querySelector('[data-action="restore-stage"]').dataset.value, 'VALIDATE')
  })
})

test('inherited approvals stay locked across descendants and surface in continuation preview', () => {
  let library = sampleLibrary()
  const pubApproval = makeApproval('w-pub-approval', 'Publish signoff', 'PUBLISH')
  const doneApproval = makeApproval('w-done-approval', 'Release signoff', 'DONE')
  library = saveSample(library, { ...child(library, 'team', 'project', 'default', {}), finish: 'DONE', nodes: [pubApproval, doneApproval] })
  const mine = { ...child(library, 'mine', 'personal', 'team', {}), finish: 'PUBLISH', nodes: [] }
  library = saveSample(library, mine)

  const publishPlan = layout(library, entry(library, 'mine').template)
  assert.ok(publishPlan.steps.includes('w-pub-approval'))
  assert.ok(!publishPlan.steps.includes('w-done-approval'))
  assert.equal(publishPlan.origins.nodes['w-pub-approval'], 'inherited')
  assert.throws(() => layout(library, { ...entry(library, 'mine').template, nodes: [{ ...pubApproval, prompt: 'Weakened' }] }), /unique/)
  assert.throws(() => saveSample(library, { ...entry(library, 'mine').template, parent: 'default' }), /Cannot change parent away from team/)

  const preview = continuationPreview(library, entry(library, 'mine').template, publishPlan)
  assert.equal(preview.ok, true)
  assert.ok(preview.plan.steps.includes('w-pub-approval'))
  assert.equal(preview.plan.origins.nodes['w-pub-approval'], 'inherited')
  assert.ok(preview.plan.steps.indexOf('w-pub-approval') < preview.plan.steps.indexOf('PUBLISH'))
  assert.ok(preview.added.includes('w-done-approval'))
  assert.equal(preview.plan.origins.nodes['w-done-approval'], 'inherited')
  assert.ok(preview.plan.steps.indexOf('w-done-approval') < preview.plan.steps.indexOf('DONE'))

  // Repository-policy approval before an optional stage prevents direct children from removing that stage.
  const repoApprovalLib = libraryWithDefault({ nodes: [makeApproval('w-repro-approval', 'Triage signoff', 'REPRODUCE')] })
  const directChild = { ...child(repoApprovalLib, 'direct', 'personal', 'default', {}), finish: 'DONE', removed: ['REPRODUCE'] }
  assert.throws(() => layout(repoApprovalLib, directChild), /Move the nodes placed before REPRODUCE first/)

  withFakeDom(({ makeNode, textOf }) => {
    const diagramRoot = renderStudio(makeNode, library, entry(library, 'mine').template, { plan: publishPlan })
    assert.match(textOf(diagramRoot), /Release signoff/)
    assert.doesNotMatch(textOf(diagramRoot), /W done approval/i)

    const nodeRoot = renderStudio(makeNode, library, entry(library, 'mine').template, {
      plan: publishPlan, mode: 'node', selected: 'w-pub-approval', locked: true, editing: pubApproval
    })
    const fields = nodeRoot.querySelectorAll('input,select,textarea')
    assert.ok(fields.length > 0 && fields.every(f => f.disabled))
    assert.match(textOf(nodeRoot), /required by the parent workflow/)
    assert.equal(nodeRoot.querySelector('[data-action="remove"]'), null)
    assert.equal(nodeRoot.querySelectorAll('button').some(b => b.type === 'submit'), false)
    assert.equal(nodeRoot.querySelector('[data-action="load"]').dataset.value, 'team')
  })
})

test('node limits count inherited and own nodes together and disable add controls at capacity', () => {
  let library = sampleLibrary()
  const max = library.catalog.max_nodes
  const atMaxOwn = { ...child(library, 'max-own', 'personal', 'default', {}), finish: 'DONE',
    nodes: Array.from({ length: max }, (_, i) => makeCustom(i)) }
  assert.equal(layout(library, atMaxOwn).nodes.length, max)
  assert.throws(() => layout(library, { ...atMaxOwn, nodes: [...atMaxOwn.nodes, makeCustom(max)] }), /node limit/)

  const inherited = [makeApproval('w-a1', 'Gate 1', 'VERIFY'), makeApproval('w-a2', 'Gate 2', 'PUBLISH')]
  library = saveSample(library, { ...child(library, 'team', 'project', 'default', {}), finish: 'DONE', nodes: inherited })
  const combinedOk = { ...child(library, 'combined-ok', 'personal', 'team', {}), finish: 'DONE',
    nodes: Array.from({ length: max - inherited.length }, (_, i) => makeCustom(i)) }
  const combinedPlan = layout(library, combinedOk)
  assert.equal(combinedPlan.nodes.length, max)
  assert.throws(() => layout(library, { ...combinedOk, nodes: [...combinedOk.nodes, makeCustom(max)] }), /node limit/)

  withFakeDom(({ makeNode }) => {
    const diagramRoot = renderStudio(makeNode, library, combinedOk, { plan: combinedPlan })
    const addBtn = diagramRoot.querySelector('.wf-add')
    assert.equal(addBtn.disabled, true)
    assert.match(addBtn.title, /node limit/)
    const rowInserts = diagramRoot.querySelectorAll('.wf-insert').filter(btn => !btn.hidden)
    assert.ok(rowInserts.length > 0 && rowInserts.every(btn => btn.disabled))

    const coreRoot = renderStudio(makeNode, library, combinedOk, { plan: combinedPlan, mode: 'core', selected: 'PLAN' })
    const insertBefore = coreRoot.querySelector('.wf-before')
    assert.ok(insertBefore)
    assert.equal(insertBefore.disabled, true)
    assert.match(insertBefore.title, /node limit/)
  })
})

test('shortening a workflow keeps removed stages so continuing to Done does not restore Publish', () => {
  const initial = sampleLibrary()
  const base = { ...child(initial, 'no-pub', 'personal', 'default', {}), finish: 'DONE', removed: ['PUBLISH'] }
  const saved = saveSample(initial, base)
  const form = {
    mode: 'meta',
    editing: entry(saved, 'no-pub').template,
    library: saved,
    baseParent: 'default',
    applied: null,
    change(next) {
      this.applied = next
      return next
    },
    errorMessage(message) {
      throw new Error(message)
    }
  }
  const data = new FormData()
  data.set('name', 'no-pub')
  data.set('parent', 'default')
  data.set('scope', 'personal')
  data.set('finish', 'VERIFY')
  Studio.prototype.apply.call(form, data)

  assert.equal(form.applied.finish, 'VERIFY')
  assert.deepEqual(form.applied.removed, ['PUBLISH'])

  const resaved = saveSample(saved, form.applied)
  const reopened = entry(resaved, 'no-pub').template
  assert.deepEqual(reopened.removed, ['PUBLISH'])
  const extended = continueDraftToDone(resaved, reopened)
  assert.equal(extended.finish, 'DONE')
  assert.deepEqual(extended.removed, ['PUBLISH'])
  assert.ok(!layout(resaved, extended).steps.includes('PUBLISH'))

  withFakeDom(({ makeNode }) => {
    const root = renderStudio(makeNode, resaved, reopened, { plan: layout(resaved, reopened) })
    const removedBox = root.querySelector('.wf-removed')
    assert.ok(removedBox, 'dormant owned removal is visible')
    assert.match(removedBox.textContent, /Publish · Beyond ending/)
    const restoreBtn = removedBox.querySelector('[data-action="restore-stage"]')
    assert.equal(restoreBtn.dataset.value, 'PUBLISH')
  })

  const restoredDormant = restoreStage(reopened, 'PUBLISH', resaved)
  assert.equal(restoredDormant.finish, 'VERIFY')
  assert.deepEqual(restoredDormant.removed || [], [])

  const parentKeepingPublish = { ...child(resaved, 'team-pub', 'project', 'default', {}), finish: 'DONE' }
  const withParent = saveSample(resaved, parentKeepingPublish)
  const inheritedLib = saveSample(withParent, { ...child(withParent, 'team-rem', 'project', 'default', {}), finish: 'DONE', removed: ['PUBLISH'] })
  const childOfRemoved = { ...child(inheritedLib, 'child-rem', 'personal', 'team-rem', {}), finish: 'VERIFY' }
  withFakeDom(({ makeNode }) => {
    const root = renderStudio(makeNode, inheritedLib, childOfRemoved, { plan: layout(inheritedLib, childOfRemoved) })
    assert.equal(root.querySelector('.wf-removed'), null)
  })
})
