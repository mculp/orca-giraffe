import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseLastJson,
  resolveSkydiveBin,
  resolveTerraEnv,
  runChromePanelStep,
  runLiveTerraStep,
  runVerification,
  sanitizeText
} from '../scripts/skydive-ui-verify.mjs'

test('parseLastJson extracts the final JSON line from NDJSON Terra output', () => {
  const raw = [
    '{"state":"connected","window_id":123}',
    '{"state":"action","index":1,"kind":"click"}',
    '{"state":"finished","answer":"ok","turns":2,"verification":"text_present"}'
  ].join('\n')
  const parsed = parseLastJson(raw)
  assert.equal(parsed.state, 'finished')
  assert.equal(parsed.verification, 'text_present')
})

test('resolveTerraEnv attaches default key file when env key vars are stripped', () => {
  const fakeHome = '/virtual-home'
  const expected = '/virtual-home/.config/openai/api_key'
  const env = resolveTerraEnv({ PATH: '/usr/bin' }, fakeHome, p => p === expected)
  assert.equal(env.OPENAI_API_KEY_FILE, expected)
  assert.equal(resolveSkydiveBin({}, fakeHome, p => p === '/virtual-home/.local/bin/orca-skydive'), '/virtual-home/.local/bin/orca-skydive')
})

test('sanitizeText redacts local host paths', () => {
  assert.equal(sanitizeText('failed at /Users/example/work/app.mjs:10'), 'failed at <path>')
})

test('runChromePanelStep retries once on known macOS headless Chrome teardown flake', () => {
  let calls = 0
  const exec = () => {
    calls += 1
    if (calls === 1) return { status: 1, stdout: '', stderr: 'Teardown watchdog expired; recording dump' }
    return { status: 0, stdout: 'ok: 270x844 and 1280x800', stderr: '' }
  }
  const outcome = runChromePanelStep('/repo', {}, exec)
  assert.equal(calls, 2)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.note, 'chrome panel ok')
})

test('runVerification emits exact Giraffe ToolNode 3-key schema and skips Terra when GIRAFFE_SKIP_TERRA=1', () => {
  const exec = (cmd, args) => {
    if (cmd === 'orca' && args[1] === 'validate') return { status: 0, stdout: JSON.stringify({ ok: true, result: { valid: true } }), stderr: '' }
    if (cmd === 'orca' && args[1] === 'test') return { status: 0, stdout: JSON.stringify({ ok: true, result: { code: 0, files: ['a.test.mjs', 'b.test.mjs'] } }), stderr: '' }
    if (cmd === 'bash' && args[0] === 'tests/orca_panel_test.sh') return { status: 0, stdout: 'ok', stderr: '' }
    throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`)
  }
  const result = runVerification({ cwd: '/repo', env: { GIRAFFE_SKIP_TERRA: '1' }, platform: 'darwin', exec })
  assert.deepEqual(Object.keys(result).sort(), ['errors', 'pass', 'summary'])
  assert.equal(result.pass, true)
  assert.deepEqual(result.errors, [])
  assert.match(result.summary, /validate ok/)
  assert.match(result.summary, /plugin tests ok \(2 files\)/)
  assert.match(result.summary, /chrome panel ok/)
  assert.match(result.summary, /terra skipped/)
})

test('runLiveTerraStep verifies Terra AND independent Orca AX tree, failing closed when AX lacks Workflow Studio', () => {
  const fakeHome = '/virtual-home'
  const skydive = '/virtual-home/.local/bin/orca-skydive'
  const makeExec = axHasStudio => (cmd, args) => {
    if (cmd === skydive && args.includes('--doctor')) {
      return { status: 0, stdout: JSON.stringify({ api_key_configured: true, permissions: { accessibility: true, screenshots: true } }), stderr: '' }
    }
    if (cmd === 'orca' && args[1] === 'list-windows') {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { windows: [{ id: 999, isMinimized: false, isOffscreen: false }] } }), stderr: '' }
    }
    if (cmd === 'orca' && args[1] === 'open') return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    if (cmd === 'orca' && args[1] === 'list') {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { plugins: [{ pluginKey: 'local.giraffe', status: 'running', needsReconsent: false }] } }), stderr: '' }
    }
    if (cmd === skydive && args.includes('--execute')) {
      return { status: 0, stdout: '{"state":"connected"}\n{"state":"finished","turns":3,"verification":"text_present"}\n', stderr: '' }
    }
    if (cmd === 'orca' && args[1] === 'get-app-state' && args.includes('Workflow Studio')) {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { snapshot: { treeText: axHasStudio ? '10 text Workflow Studio' : 'No elements match' } } }), stderr: '' }
    }
    if (cmd === 'orca' && args[1] === 'get-app-state' && args.includes('alert')) {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { snapshot: { treeText: 'No elements match' } } }), stderr: '' }
    }
    throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`)
  }

  const passOutcome = runLiveTerraStep({ cwd: '/repo', env: {}, platform: 'darwin', home: fakeHome, exists: p => p === skydive, exec: makeExec(true) })
  assert.equal(passOutcome.ok, true)
  assert.equal(passOutcome.skipped, false)
  assert.match(passOutcome.note, /terra live UI ok \(window 999/)

  const failOutcome = runLiveTerraStep({ cwd: '/repo', env: {}, platform: 'darwin', home: fakeHome, exists: p => p === skydive, exec: makeExec(false) })
  assert.equal(failOutcome.ok, false)
  assert.match(failOutcome.error, /independent AX verification failed/)
})

test('runVerification fails closed when any step fails', () => {
  const exec = (cmd, args) => {
    if (cmd === 'orca' && args[1] === 'validate') return { status: 1, stdout: '', stderr: 'invalid manifest' }
    if (cmd === 'orca' && args[1] === 'test') return { status: 0, stdout: JSON.stringify({ ok: true, result: { code: 0, files: [] } }), stderr: '' }
    if (cmd === 'bash') return { status: 0, stdout: 'ok', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const result = runVerification({ cwd: '/repo', env: { GIRAFFE_SKIP_TERRA: '1' }, platform: 'linux', exec })
  assert.equal(result.pass, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /orca plugin validate failed/)
})
