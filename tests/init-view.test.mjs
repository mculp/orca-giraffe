import test from 'node:test'
import assert from 'node:assert/strict'
import { formatStack } from '../panel/init-view.mjs'

test('formatStack labels orca_plugin and keeps known labels', () => {
  assert.equal(formatStack('orca_plugin'), 'Orca plugin')
  assert.equal(formatStack('ruby'), 'Ruby')
  assert.equal(formatStack('rails'), 'Ruby on Rails')
  assert.equal(formatStack('node'), 'Node')
  assert.equal(formatStack('python'), 'Python')
  assert.equal(formatStack('go'), 'Go')
})

test('formatStack normalizes unknown keys', () => {
  assert.equal(formatStack('my_custom_stack'), 'My custom stack')
  assert.equal(formatStack('next-app'), 'Next app')
  assert.equal(formatStack('a__b--c'), 'A b c')
})

test('formatStack falls back to Repository', () => {
  for (const v of [undefined, null, '', '   ', '_-_']) assert.equal(formatStack(v), 'Repository')
})
