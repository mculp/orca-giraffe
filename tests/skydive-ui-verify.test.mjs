import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseLastJson,
  resolveSkydiveBin,
  resolveTerraEnv,
  runChromePanelStep,
  runLiveTerraStep,
  runVerification,
  runVerificationDetailed,
  parseArgs,
  formatDiagnostics,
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
  const result = runVerification({ cwd: '/repo', env: { GIRAFFE_SKIP_TERRA: '1' }, platform: 'darwin', exec, clock: (() => { let n = 0; return () => (n++ % 2 === 0 ? 0 : 5) })() })
  assert.deepEqual(Object.keys(result).sort(), ['errors', 'pass', 'summary'])
  assert.equal(result.pass, true)
  assert.deepEqual(result.errors, [])
  assert.match(result.summary, /validate ok/)
  assert.match(result.summary, /plugin tests ok \(2 files, 5ms\)/)
  assert.match(result.summary, /validate ok \(5ms\)/)
  assert.match(result.summary, /chrome panel ok/)
  assert.match(result.summary, /terra skipped/)
})

const LIVE_HOME = '/virtual-home'
const LIVE_SKYDIVE = '/virtual-home/.local/bin/orca-skydive'
function liveExec({ axTree = () => null, terraState = 'finished', calls = [] } = {}) {
  return (cmd, args) => {
    calls.push([cmd, ...args])
    const ok = o => ({ status: 0, stdout: JSON.stringify(o), stderr: '' })
    if (cmd === LIVE_SKYDIVE && args.includes('--doctor')) return ok({ api_key_configured: true, permissions: { accessibility: true, screenshots: true } })
    if (cmd === 'orca' && args[1] === 'list-windows') return ok({ ok: true, result: { windows: [{ id: 999, isMinimized: false, isOffscreen: false }] } })
    if (cmd === 'orca' && args[1] === 'open') return ok({ ok: true })
    if (cmd === 'orca' && args[1] === 'list') return ok({ ok: true, result: { plugins: [{ pluginKey: 'local.giraffe', status: 'running', needsReconsent: false }] } })
    if (cmd === LIVE_SKYDIVE && args.includes('--execute')) {
      return { status: 0, stdout: `{"state":"connected"}\n{"state":"${terraState}","turns":3,"verification":"text_present"}\n`, stderr: '' }
    }
    if (cmd === 'orca' && args[1] === 'get-app-state') {
      const query = args[args.indexOf('--query') + 1]
      const hit = axTree(query)
      return ok({ ok: true, result: { snapshot: { treeText: hit ?? 'No elements match' } } })
    }
    throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`)
  }
}
const healthyAx = query => (['Refresh runs', 'New run', 'Workflow Studio', 'Insert before'].includes(query) ? `3 button ${query}` : null)
const runLive = exec => runLiveTerraStep({ cwd: '/repo', env: {}, platform: 'darwin', home: LIVE_HOME, exists: p => p === LIVE_SKYDIVE, exec })

test('runLiveTerraStep checks BOTH Run Inspector and Workflow Studio via pinned background calls', () => {
  const calls = []
  const outcome = runLive(liveExec({ axTree: healthyAx, calls }))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.skipped, false)
  assert.equal(outcome.note, 'terra live UI ok (window 999, turns=6)')
  const queries = calls.filter(c => c[2] === 'get-app-state').map(c => c[c.indexOf('--query') + 1])
  for (const q of ['Refresh runs', 'New run', 'Workflow Studio', 'Insert before', 'Something went wrong', 'alert']) assert.ok(queries.includes(q), q)
  assert.equal(calls.filter(c => c.includes('--execute')).length, 2)
  // Focus: every window-scoped call is pinned and nothing foregrounds Orca.
  for (const c of calls.filter(x => x[2] === 'get-app-state' || x.includes('--execute'))) {
    assert.equal(c[c.indexOf('--window-id') + 1], '999')
    assert.equal(c[c.indexOf('--app') + 1], 'Orca')
  }
  assert.ok(!calls.some(c => c.some(a => /foreground|activate|focus|raise/i.test(a) && !/^Work ONLY/.test(a))))
})

test('runLiveTerraStep fails closed when Studio-only step controls are missing despite Terra finished', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'Insert before' ? null : healthyAx(q)) }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /Workflow Studio view not shown/)
})

test('runLiveTerraStep fails closed when Workflow Studio heading is absent', () => {
  let studioQueries = 0
  // The Inspector control check sees the button on the first query; the Studio heading is missing on the second.
  const outcome = runLive(liveExec({ axTree: q => (q === 'Workflow Studio' ? (studioQueries++ === 0 ? '3 button Workflow Studio' : null) : healthyAx(q)) }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /heading absent/)
})

test('runLiveTerraStep fails closed when Run Inspector controls are missing', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'New run' ? null : healthyAx(q)) }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /Run Inspector controls missing.*New run/)
})

test('runLiveTerraStep fails closed on an error banner even when Terra reports finished', () => {
  for (const banner of ['Something went wrong', 'Giraffe returned an unexpected response']) {
    const outcome = runLive(liveExec({ axTree: q => (q === banner ? `7 text ${banner}. Refresh and try again.` : healthyAx(q)) }))
    assert.equal(outcome.ok, false, banner)
    assert.match(outcome.error, /error banner/)
  }
  const alertOutcome = runLive(liveExec({ axTree: q => (q === 'alert' ? '9 alert Something broke' : healthyAx(q)) }))
  assert.equal(alertOutcome.ok, false)
  assert.match(alertOutcome.error, /error banner/)
})

test('runLiveTerraStep ignores a harmless word containing alert', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'alert' ? '2 text Alerts digest' : healthyAx(q)) }))
  assert.equal(outcome.ok, true)
})

test('runLiveTerraStep fails when Terra does not finish', () => {
  const outcome = runLive(liveExec({ axTree: healthyAx, terraState: 'failed' }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /background Terra check failed/)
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

const okExec = (cmd, args) => {
  if (cmd === 'orca' && args[1] === 'validate') return { status: 0, stdout: JSON.stringify({ ok: true, result: { valid: true } }), stderr: '' }
  if (cmd === 'orca' && args[1] === 'test') return { status: 0, stdout: JSON.stringify({ ok: true, result: { code: 0, files: [] } }), stderr: '' }
  if (cmd === 'bash') return { status: 0, stdout: 'ok', stderr: '' }
  throw new Error('unexpected')
}

test('parseArgs accepts --skip-terra and both diagnostics aliases', () => {
  assert.deepEqual(parseArgs([]), { skipTerra: false, diagnostics: false })
  assert.equal(parseArgs(['--skip-terra']).skipTerra, true)
  assert.equal(parseArgs(['--diagnostics']).diagnostics, true)
  assert.equal(parseArgs(['--json-diagnostics']).diagnostics, true)
})

test('skipTerra skips the live check with a note naming the flag and still passes', () => {
  const result = runVerification({ cwd: '/repo', env: {}, platform: 'darwin', exec: okExec, skipTerra: true })
  assert.equal(result.pass, true)
  assert.match(result.summary, /terra skipped \(--skip-terra\)/)
})

test('formatDiagnostics reports name/status/ms with sanitized strings', () => {
  const { checks } = runVerificationDetailed({ cwd: '/repo', env: { GIRAFFE_SKIP_TERRA: '1' }, exec: okExec })
  const report = JSON.parse(formatDiagnostics([...checks, { name: '/Users/someone/x', status: 'failed', ms: 1 }]))
  assert.equal(report.diagnostics.length, 5)
  assert.deepEqual(Object.keys(report.diagnostics[0]), ['name', 'status', 'ms'])
  assert.equal(report.diagnostics[4].name, '<path>')
})

test('CLI keeps stdout to 3 keys, diagnostics on stderr only, exit 0 on failure', async () => {
  const { spawnSync } = await import('node:child_process')
  const script = new URL('../scripts/skydive-ui-verify.mjs', import.meta.url).pathname
  const r = spawnSync(process.execPath, [script, '--skip-terra', '--json-diagnostics'], {
    encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' }
  })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(Object.keys(out).sort(), ['errors', 'pass', 'summary'])
  assert.equal(out.pass, false)
  assert.equal(JSON.parse(r.stderr.trim().split('\n').pop()).diagnostics.length, 4)
  assert.doesNotMatch(r.stdout, /diagnostics/)
})
