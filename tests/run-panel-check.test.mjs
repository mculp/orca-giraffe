import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isChromeTeardownFlake, parseArgs, runPanelCheck } from '../scripts/run-panel-check.mjs'

test('isChromeTeardownFlake matches only the known transient flakes', () => {
  assert.equal(isChromeTeardownFlake('Teardown watchdog expired; dump'), true)
  assert.equal(isChromeTeardownFlake('CVDisplayLinkCreateWithCGDisplay failed'), true)
  assert.equal(isChromeTeardownFlake('Uncaught TypeError: x is undefined'), false)
  assert.equal(isChromeTeardownFlake(undefined), false)
})

const FLAKES = ['Teardown watchdog expired', 'CVDisplayLinkCreateWithCGDisplay failed']

test('runPanelCheck by default survives two consecutive teardown flakes', () => {
  let calls = 0
  const exec = (cmd, args, opts) => {
    calls++
    assert.equal(cmd, 'bash')
    assert.deepEqual(args, ['tests/orca_panel_test.sh'])
    assert.equal(opts.timeout, 90_000)
    return calls <= 2
      ? { status: 1, stdout: '', stderr: FLAKES[calls - 1] }
      : { status: 0, stdout: 'ok', stderr: '' }
  }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 3)
  assert.deepEqual(res, { status: 0, stdout: 'ok', stderr: '', attempts: 3, retried: true })
})

test('runPanelCheck gives up after 3 attempts by default', () => {
  let calls = 0
  const exec = () => { calls++; return { status: 1, stdout: '', stderr: FLAKES[1] } }
  const res = runPanelCheck({ exec, cwd: '.' })
  assert.equal(calls, 3)
  assert.equal(res.status, 1)
  assert.equal(res.attempts, 3)
  assert.equal(res.retried, true)
})

test('runPanelCheck honors explicit retries 0 and 1', () => {
  for (const [retries, expected] of [[0, 1], [1, 2]]) {
    let calls = 0
    const exec = () => { calls++; return { status: 1, stdout: '', stderr: FLAKES[0] } }
    const res = runPanelCheck({ exec, cwd: '.', retries })
    assert.equal(calls, expected)
    assert.equal(res.attempts, expected)
    assert.equal(res.retried, expected > 1)
  }
})

test('runPanelCheck rejects invalid retries before exec', () => {
  for (const retries of [-1, 6, 99, 1.5, NaN, '2', null]) {
    let calls = 0
    const exec = () => { calls++; return { status: 0, stdout: '', stderr: '' } }
    assert.throws(() => runPanelCheck({ exec, cwd: '.', retries }), RangeError)
    assert.equal(calls, 0)
  }
  assert.doesNotThrow(() => runPanelCheck({ exec: () => ({ status: 0 }), cwd: '.', retries: 5 }))
})

test('parseArgs accepts valid --retries forms', () => {
  assert.deepEqual(parseArgs([]), {})
  assert.deepEqual(parseArgs(['--retries', '0']), { retries: 0 })
  assert.deepEqual(parseArgs(['--retries', '1']), { retries: 1 })
  assert.deepEqual(parseArgs(['--retries=2']), { retries: 2 })
  assert.deepEqual(parseArgs(['--retries=5']), { retries: 5 })
})

test('parseArgs rejects invalid arguments with usage', () => {
  const bad = [['--retries', '-1'], ['--retries', 'abc'], ['--retries', '1.5'], ['--retries', '6'], ['--retries=99'], ['--retries'], ['--bogus']]
  for (const argv of bad) assert.throws(() => parseArgs(argv), /usage: run-panel-check/, argv.join(' '))
})

test('CLI exits non-zero with usage on invalid args without running Chrome', () => {
  for (const args of [['--retries', '99'], ['--retries'], ['--nope']]) {
    const res = spawnSync(process.execPath, ['scripts/run-panel-check.mjs', ...args], { encoding: 'utf8' })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /usage: run-panel-check/)
  }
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
