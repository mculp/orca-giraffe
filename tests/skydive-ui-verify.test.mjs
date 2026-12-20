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
  giraffeSubtree,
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
      return ok({ ok: true, result: { snapshot: { treeText: hit ?? `No elements match "${query}".` } } })
    }
    throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`)
  }
}
const healthyAx = query => (['Refresh runs', 'New run', 'Workflow Studio', 'Insert before', 'Activity'].includes(query) ? `3 button ${query}` : null)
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

test('runLiveTerraStep fails closed when an Inspector control is present but disabled', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'Refresh runs' ? '3 button (disabled) Refresh runs' : healthyAx(q)) }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /Run Inspector controls missing or inactive.*Refresh runs/)
})

test('runLiveTerraStep accepts the setup control in place of New run', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'New run' ? null : q === 'Zero-config setup' ? '4 text Zero-config setup' : healthyAx(q)) }))
  assert.equal(outcome.ok, true)
})

test('runLiveTerraStep fails closed on an error banner even when Terra reports finished', () => {
  // The banner is visible ONLY while the Run Inspector is showing (before the Studio Terra run),
  // so only the Inspector-phase banner check can catch it.
  const inspectorOnly = (banner, tree) => {
    const calls = []
    const base = liveExec({ axTree: q => (q === banner ? tree : healthyAx(q)), calls })
    const exec = (cmd, args) => {
      const res = base(cmd, args)
      return res
    }
    const phaseExec = (cmd, args, opts) => {
      const executes = calls.filter(c => c.includes('--execute')).length
      if (cmd === 'orca' && args[1] === 'get-app-state' && executes >= 2 && args[args.indexOf('--query') + 1] === banner) {
        return { status: 0, stdout: JSON.stringify({ ok: true, result: { snapshot: { treeText: 'No elements match' } } }), stderr: '' }
      }
      return exec(cmd, args, opts)
    }
    return runLive(phaseExec)
  }
  for (const [banner, tree] of [
    ['Something went wrong', '1 group Giraffe\n  7 text Something went wrong. Refresh and try again.'],
    ['Giraffe returned an unexpected response', '7 text Giraffe returned an unexpected response'],
    ['Could not read this run', '1 group Giraffe\n  7 text Could not read this run from a previous workspace'],
    ['alert', '1 group Giraffe\n  9 alert Something broke']
  ]) {
    const outcome = inspectorOnly(banner, tree)
    assert.equal(outcome.ok, false, banner)
    assert.match(outcome.error, /error banner in the Giraffe Run Inspector/, banner)
  }
  // A banner that only appears in the Studio phase is reported against Workflow Studio.
  const calls = []
  const base = liveExec({ axTree: q => (q === 'Something went wrong' ? '1 group Giraffe\n  7 text Something went wrong' : healthyAx(q)), calls })
  const studioOnly = runLive((cmd, args, opts) => {
    const executes = calls.filter(c => c.includes('--execute')).length
    if (cmd === 'orca' && args[1] === 'get-app-state' && executes < 2 && args[args.indexOf('--query') + 1] === 'Something went wrong') {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { snapshot: { treeText: 'No elements match' } } }), stderr: '' }
    }
    return base(cmd, args, opts)
  })
  assert.equal(studioOnly.ok, false)
  assert.match(studioOnly.error, /error banner in the Giraffe Workflow Studio/)
})

test('runLiveTerraStep fails closed when banner AX queries error out', () => {
  for (const phase of ['Run Inspector', 'Workflow Studio']) {
    const calls = []
    const base = liveExec({ axTree: healthyAx, calls })
    const outcome = runLive((cmd, args, opts) => {
      const executes = calls.filter(c => c.includes('--execute')).length
      const inPhase = phase === 'Run Inspector' ? executes < 2 : executes >= 2
      if (inPhase && cmd === 'orca' && args[1] === 'get-app-state' && ['Something went wrong', 'Giraffe returned an unexpected response', 'alert'].includes(args[args.indexOf('--query') + 1])) {
        calls.push([cmd, ...args])
        return { status: 1, stdout: '', stderr: 'ax failed' }
      }
      return base(cmd, args, opts)
    })
    assert.equal(outcome.ok, false, phase)
    assert.match(outcome.error, new RegExp(`independent AX banner check unavailable for the Giraffe ${phase}`))
  }
})

test('runLiveTerraStep ignores alerts outside the Giraffe panel subtree', () => {
  const outside = '1 window Orca\n  2 alert Update available\n3 group Giraffe\n  4 button Refresh runs'
  const outcome = runLive(liveExec({ axTree: q => (q === 'alert' ? outside : healthyAx(q)) }))
  assert.equal(outcome.ok, true)
})

test('runLiveTerraStep treats the real `No elements match "<query>".` status line as no banner', () => {
  const miss = q => `No elements match "${q}".`
  const bannerQueries = ['Something went wrong', 'Giraffe returned an unexpected response', 'Could not read this run', 'alert']
  const outcome = runLive(liveExec({ axTree: q => (bannerQueries.includes(q) ? miss(q) : healthyAx(q)) }))
  assert.equal(outcome.ok, true, outcome.error)
  // A real AX element line under Giraffe still fails closed alongside the status text.
  const bad = runLive(liveExec({ axTree: q => (q === 'Giraffe returned an unexpected response' ? '1 group Giraffe\n  7 text Giraffe returned an unexpected response' : bannerQueries.includes(q) ? miss(q) : healthyAx(q)) }))
  assert.equal(bad.ok, false)
  assert.match(bad.error, /error banner in the Giraffe Run Inspector/)
})

test('giraffeSubtree ignores CLI status lines that mention Giraffe', () => {
  assert.equal(giraffeSubtree('No elements match "Giraffe returned an unexpected response".'), '')
  assert.equal(giraffeSubtree('2 of 9 elements match "Giraffe".'), '')
  assert.equal(giraffeSubtree('1 group Giraffe\n  2 text hi'), '1 group Giraffe\n  2 text hi')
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

test('summary lists a millisecond timing for all four checks when live Terra runs', () => {
  const base = liveExec({ axTree: healthyAx })
  const exec = (cmd, args) => {
    if (cmd === 'orca' && args[1] === 'validate') return { status: 0, stdout: JSON.stringify({ ok: true, result: { valid: true } }), stderr: '' }
    if (cmd === 'orca' && args[1] === 'test') return { status: 0, stdout: JSON.stringify({ ok: true, result: { code: 0, files: ['a', 'b'] } }), stderr: '' }
    if (cmd === 'bash') return { status: 0, stdout: 'ok', stderr: '' }
    return base(cmd, args)
  }
  let t = 0
  const result = runVerification({ cwd: '/repo', env: {}, platform: 'darwin', home: LIVE_HOME, exists: p => p === LIVE_SKYDIVE, exec, clock: () => (t += 7) })
  assert.deepEqual(Object.keys(result).sort(), ['errors', 'pass', 'summary'])
  assert.equal(result.pass, true)
  assert.match(result.summary, /validate ok \(7ms\)/)
  assert.match(result.summary, /plugin tests ok \(2 files, 7ms\)/)
  assert.match(result.summary, /chrome panel ok \(7ms\)/)
  assert.match(result.summary, /terra live UI ok \(window 999, turns=6, 7ms\)/)
})

test('runChromePanelStep does not retry a genuine panel JS error', () => {
  let calls = 0
  const exec = () => {
    calls += 1
    return { status: 1, stdout: '', stderr: 'Uncaught TypeError: x is not a function (console error)' }
  }
  const outcome = runChromePanelStep('/repo', {}, exec)
  assert.equal(calls, 1)
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /orca_panel_test\.sh failed/)
})

test('live flow records only pinned, non-foreground window calls and AX queries are distinct', () => {
  const calls = []
  const outcome = runLive(liveExec({ axTree: healthyAx, calls }))
  assert.equal(outcome.ok, true)
  for (const c of calls.filter(x => x[0] === 'orca' && x[1] === 'computer' && x[2] !== 'list-windows')) {
    assert.ok(c.includes('--app') && c[c.indexOf('--app') + 1] === 'Orca')
    assert.ok(c.includes('--window-id') && c[c.indexOf('--window-id') + 1] === '999')
  }
  assert.ok(!calls.some(c => c.some(a => /^--(foreground|activate|focus|raise)/i.test(a))))
  const queries = calls.filter(c => c[2] === 'get-app-state').map(c => c[c.indexOf('--query') + 1])
  assert.ok(queries.filter(q => q === 'Workflow Studio').length >= 2)
  assert.ok(queries.includes('Insert before'))
})

test('environment-unavailable cases remain passing skips', () => {
  const base = { cwd: '/repo', env: {}, platform: 'darwin', home: LIVE_HOME }
  const noBin = runLiveTerraStep({ ...base, exists: () => false, exec: () => { throw new Error('no') } })
  assert.deepEqual([noBin.ok, noBin.skipped], [true, true])
  const noDoctor = runLiveTerraStep({ ...base, exists: p => p === LIVE_SKYDIVE, exec: () => ({ status: 1, stdout: '', stderr: 'x' }) })
  assert.deepEqual([noDoctor.ok, noDoctor.skipped], [true, true])
  const inner = liveExec({ axTree: healthyAx })
  const noWindow = runLiveTerraStep({
    ...base,
    exists: p => p === LIVE_SKYDIVE,
    exec: (cmd, args) => (args[1] === 'list-windows' ? { status: 0, stdout: JSON.stringify({ ok: true, result: { windows: [] } }), stderr: '' } : inner(cmd, args))
  })
  assert.deepEqual([noWindow.ok, noWindow.skipped], [true, true])
  assert.match(noWindow.note, /no Orca window/)
})

test('CLI works with each diagnostics alias and --skip-terra; no home paths leak to stderr', async () => {
  const { spawnSync } = await import('node:child_process')
  const { homedir } = await import('node:os')
  const script = new URL('../scripts/skydive-ui-verify.mjs', import.meta.url).pathname
  for (const flags of [['--skip-terra'], ['--skip-terra', '--diagnostics'], ['--skip-terra', '--json-diagnostics']]) {
    const r = spawnSync(process.execPath, [script, ...flags], { encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } })
    assert.equal(r.status, 0, flags.join(' '))
    assert.deepEqual(Object.keys(JSON.parse(r.stdout)).sort(), ['errors', 'pass', 'summary'])
    if (flags.length > 1) {
      const report = JSON.parse(r.stderr.trim().split('\n').pop())
      assert.equal(report.diagnostics.length, 4)
      assert.ok(!r.stderr.includes(homedir()))
    } else {
      assert.equal(r.stderr, '')
    }
    assert.ok(!r.stdout.includes(homedir()))
  }
})

test('runLiveTerraStep rejects echoed no-match responses as evidence for positive checks', () => {
  for (const missing of ['Refresh runs', 'Workflow Studio', 'Insert before']) {
    const outcome = runLive(liveExec({ axTree: q => (q === missing ? null : healthyAx(q)) }))
    assert.equal(outcome.ok, false, missing)
  }
})

test('runLiveTerraStep fails closed when only the run list (no Inspector Activity tab) is shown', () => {
  const outcome = runLive(liveExec({ axTree: q => (q === 'Activity' ? null : healthyAx(q)) }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /Run Inspector not shown/)
})
