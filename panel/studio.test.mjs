import test from 'node:test'
import assert from 'node:assert/strict'
import { adoptPrId, duplicate, entry, layout, sampleLibrary } from './studio-model.mjs'

test('project presets and Adopt PR are built in with validated project mode', () => {
  const library = sampleLibrary()
  for (const [id, mode] of [['giraffe-project-prototype', 'prototype'], ['giraffe-project-stack', 'stack']]) {
    const template = entry(library, id).template
    assert.equal(template.project_mode, mode)
    const copy = layout(library, duplicate(template))
    assert.equal(copy.project_mode, mode)
    assert.deepEqual(copy.settings, template.settings)
    const extended = layout(library, duplicate(template, true))
    assert.equal(extended.project_mode, mode)
    assert.throws(() => layout(library, { ...duplicate(template), finish: 'PUBLISH' }), /Project workflows must finish with delivery/)
    assert.throws(() => layout(library, { ...duplicate(template, true), project_mode: mode === 'stack' ? 'prototype' : 'stack' }), /cannot change its project mode/)
  }
  assert.equal(entry(library, adoptPrId).template.finish, 'PLAN')
})

test('custom nodes and cross-stage links build a graph and reject skipped conditional stages', () => {
  const library = sampleLibrary()
  const intake = { id: 'w-intake', kind: 'custom', name: 'Intake notes', before: 'PLAN', after: [], prompt: 'Summarize constraints.' }
  const release = { id: 'w-release', kind: 'custom', name: 'Release note', before: 'VERIFY', after: ['w-intake'], prompt: 'Note risks.' }
  const draft = { ...entry(library, 'default').template, id: 'team-graph', name: 'Team graph', scope: 'personal', version: 0,
    finish: 'PUBLISH', nodes: [intake, release] }
  const plan = layout(library, draft)
  assert.deepEqual(plan.dependencies['w-release'], ['w-intake'])
  assert.deepEqual(plan.dependencies.PLAN, ['w-intake'])
  assert.ok(plan.steps.indexOf('w-intake') < plan.steps.indexOf('PLAN'))
  assert.ok(plan.steps.indexOf('w-release') < plan.steps.indexOf('VERIFY'))
  const approval = { id: 'w-approval', kind: 'approval', name: 'Approve', before: 'VALIDATE', after: [], prompt: 'Approve?' }
  const gated = { ...draft, id: 'gated', nodes: [approval, { ...release, before: 'DONE', after: ['w-approval'] }] }
  assert.throws(() => layout(library, gated), /conditional stage/)
})
