import test from 'node:test'
import assert from 'node:assert/strict'
import { isChromeTeardownFlake, runPanelCheck } from '../scripts/run-panel-check.mjs'

test('isChromeTeardownFlake matches only the known transient flakes', () => {
  assert.equal(isChromeTeardownFlake('Teardown watchdog expired; dump'), true)
  assert.equal(isChromeTeardownFlake('CVDisplayLinkCreateWithCGDisplay failed'), true)
  assert.equal(isChromeTeardownFlake('Uncaught TypeError: x is undefined'), false)
  assert.equal(isChromeTeardownFlake(undefined), false)
})

test('runPanelCheck retries once on teardown flake and reports second result', () => {
  let calls = 0
  const exec = (cmd, args, opts) => {
    calls++
    assert.equal(cmd, 'bash')
    assert.deepEqual(args, ['tests/orca_panel_test.sh'])
    assert.equal(opts.timeout, 90_000)
    return calls === 1
      ? { status: 1, stdout: '', stderr: 'Teardown watchdog expired' }
      : { status: 0, stdout: 'ok', stderr: '' }
  }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 2)
  assert.deepEqual(res, { status: 0, stdout: 'ok', stderr: '', attempts: 2, retried: true })
})

test('runPanelCheck retries at most once', () => {
  let calls = 0
  const exec = () => { calls++; return { status: 1, stdout: '', stderr: 'CVDisplayLinkCreateWithCGDisplay failed' } }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 2)
  assert.equal(res.status, 1)
  assert.equal(res.retried, true)
})

test('runPanelCheck does not retry genuine failures', () => {
  let calls = 0
  const exec = () => { calls++; return { status: 1, stdout: 'console error: boom', stderr: 'assertion failed' } }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 1)
  assert.equal(res.attempts, 1)
  assert.equal(res.retried, false)
  assert.equal(res.status, 1)
})

test('runPanelCheck does not retry on success', () => {
  let calls = 0
  const exec = () => { calls++; return { status: 0, stdout: 'ok', stderr: '' } }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 1)
  assert.equal(res.retried, false)
})
