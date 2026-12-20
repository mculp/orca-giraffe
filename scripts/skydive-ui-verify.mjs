#!/usr/bin/env node
// Executable Giraffe workflow_tools verifier for orca-giraffe.
// Emits a single JSON object on stdout matching declared outputs:
//   { "pass": boolean, "summary": string, "errors": string[] }
// Exits 0 even when pass === false so Giraffe's ToolNode marks the failure
// repairable and routes back to BUILD instead of treating the tool as crashed.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPanelCheck } from './run-panel-check.mjs'

const MAX_ERROR_LEN = 320
const BANNER_QUERIES = ['Something went wrong', 'Giraffe returned an unexpected response', 'Could not read this run', 'alert']
const BANNER_RE = /Something went wrong|Giraffe returned an unexpected response|Could not read this run|\brole[=:\s]*alert\b|\balert\b\s*(?:\(|["'])|^\s*\d*\s*alert\b/im
const STUDIO_STEP_RE = /Insert before|Connections, skip and loop/i

export function sanitizeText(text) {
  return String(text || '')
    .replace(/\/(?:Users|home|private|tmp|var|opt|Volumes)\/[^\s),;"']+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_LEN)
}

export function resolveSkydiveBin(env = process.env, home = homedir(), exists = existsSync) {
  const override = typeof env.ORCA_SKYDIVE_BIN === 'string' ? env.ORCA_SKYDIVE_BIN.trim() : ''
  if (override && exists(override)) return override
  const standard = join(home, '.local', 'bin', 'orca-skydive')
  return exists(standard) ? standard : null
}

export function resolveTerraEnv(env = process.env, home = homedir(), exists = existsSync) {
  const next = { ...env }
  if (!next.OPENAI_API_KEY && !next.OPENAI_API_KEY_FILE) {
    const defaultKeyFile = join(home, '.config', 'openai', 'api_key')
    if (exists(defaultKeyFile)) next.OPENAI_API_KEY_FILE = defaultKeyFile
  }
  return next
}

export function parseLastJson(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* keep scanning upward */ }
  }
  try {
    const whole = JSON.parse(String(raw || '').trim())
    if (whole && typeof whole === 'object') return whole
  } catch { /* not JSON */ }
  return null
}

function defaultExec(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      ...opts
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    return {
      status: typeof error.status === 'number' ? error.status : 1,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : String(error.message || '')
    }
  }
}

export function runValidateStep(cwd, exec = defaultExec) {
  const res = exec('orca', ['plugin', 'validate', '.', '--json'], { cwd, timeout: 30_000 })
  const parsed = parseLastJson(res.stdout)
  if (res.status === 0 && parsed?.ok === true && parsed?.result?.valid === true) {
    return { ok: true, note: 'validate ok' }
  }
  const detail = parsed?.error?.message || res.stderr || res.stdout || `exit ${res.status}`
  return { ok: false, error: `orca plugin validate failed: ${sanitizeText(detail)}` }
}

export function runPluginTestsStep(cwd, env = process.env, exec = defaultExec) {
  const testEnv = { ...env, LC_ALL: 'C', GIRAFFE_SKIP_TERRA: '1' }
  const res = exec('orca', ['plugin', 'test', '.', '--json'], { cwd, env: testEnv, timeout: 120_000 })
  const parsed = parseLastJson(res.stdout)
  if (res.status === 0 && parsed?.ok === true && parsed?.result?.code === 0) {
    const fileCount = Array.isArray(parsed.result.files) ? parsed.result.files.length : 0
    return { ok: true, note: `plugin tests ok (${fileCount} files)` }
  }
  const detail = parsed?.error?.message || res.stderr || res.stdout || `exit ${res.status}`
  return { ok: false, error: `orca plugin test failed: ${sanitizeText(detail)}` }
}

export function runChromePanelStep(cwd, env = process.env, exec = defaultExec) {
  const res = runPanelCheck({ exec, cwd, env, timeoutMs: 90_000 })
  if (res.status === 0) {
    const skipped = /skip:\s*Chrome not installed/i.test(res.stdout)
    return { ok: true, note: skipped ? 'chrome panel skipped (no Chrome)' : 'chrome panel ok' }
  }
  return { ok: false, error: `orca_panel_test.sh failed: ${sanitizeText(res.stderr || res.stdout || `exit ${res.status}`)}` }
}

export function runLiveTerraStep({
  cwd,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
  exec = defaultExec,
  skipTerra = false
}) {
  if (skipTerra) return { ok: true, skipped: true, note: 'terra skipped (--skip-terra)' }
  if (env.GIRAFFE_SKIP_TERRA === '1') return { ok: true, skipped: true, note: 'terra skipped (GIRAFFE_SKIP_TERRA=1)' }
  if (platform !== 'darwin') return { ok: true, skipped: true, note: `terra skipped (${platform})` }

  const skydiveBin = resolveSkydiveBin(env, home, exists)
  if (!skydiveBin) return { ok: true, skipped: true, note: 'terra skipped (orca-skydive not installed)' }

  const terraEnv = resolveTerraEnv(env, home, exists)
  const doctorRes = exec(skydiveBin, ['--terra', '--doctor'], { cwd, env: terraEnv, timeout: 15_000 })
  const doctor = parseLastJson(doctorRes.stdout)
  if (doctorRes.status !== 0 || !doctor?.api_key_configured || !doctor?.permissions?.accessibility || !doctor?.permissions?.screenshots) {
    return { ok: true, skipped: true, note: 'terra skipped (doctor unavailable)' }
  }

  const winRes = exec('orca', ['computer', 'list-windows', '--app', 'Orca', '--json'], { cwd, env: terraEnv, timeout: 15_000 })
  const winJson = parseLastJson(winRes.stdout)
  const targetWindow = winJson?.result?.windows?.find(w => !w.isMinimized && !w.isOffscreen) || winJson?.result?.windows?.[0]
  if (winRes.status !== 0 || !targetWindow?.id) {
    return { ok: true, skipped: true, note: 'terra skipped (no Orca window)' }
  }

  const windowId = String(targetWindow.id)

  // Ensure the Giraffe panel is open without stealing focus.
  const openRes = exec('orca', ['plugin', 'open', 'local.giraffe', '--json'], { cwd, env: terraEnv, timeout: 15_000 })
  const openJson = parseLastJson(openRes.stdout)
  if (openRes.status !== 0 || openJson?.ok !== true) {
    return { ok: false, error: `orca plugin open local.giraffe failed: ${sanitizeText(openJson?.error?.message || openRes.stderr || openRes.stdout)}` }
  }

  // Independent check 1: confirm local.giraffe plugin is healthy and approved.
  const listRes = exec('orca', ['plugin', 'list', '--json'], { cwd, env: terraEnv, timeout: 15_000 })
  const listJson = parseLastJson(listRes.stdout)
  const giraffePlugin = listJson?.result?.plugins?.find(p => p.pluginKey === 'local.giraffe')
  if (!giraffePlugin || giraffePlugin.needsReconsent || !['running', 'idle'].includes(giraffePlugin.status)) {
    return { ok: false, error: `local.giraffe plugin unhealthy: status=${giraffePlugin?.status || 'missing'} needsReconsent=${Boolean(giraffePlugin?.needsReconsent)}` }
  }

  const axTree = query => {
    const res = exec('orca', ['computer', 'get-app-state', '--app', 'Orca', '--window-id', windowId, '--query', query, '--no-screenshot', '--json'], {
      cwd,
      env: terraEnv,
      timeout: 15_000
    })
    const text = String(parseLastJson(res.stdout)?.result?.snapshot?.treeText || '')
    // Orca echoes the query in `No elements match "<query>".`; that is an empty result, not evidence.
    return { ok: res.status === 0, tree: /^\s*No elements match\b/m.test(text) ? '' : text }
  }
  // Positive checks need a real AX element line carrying the label, never an echoed status line.
  const hasElement = (tree, re) => axElementLines(tree).some(l => re.test(l))
  // Fails closed: an AX query that errors cannot confirm the view is banner-free.
  const bannerError = view => {
    const results = BANNER_QUERIES.map(q => axTree(q))
    if (results.some(r => !r.ok)) return `independent AX banner check unavailable for the Giraffe ${view}`
    if (results.some(r => !/^\s*No elements match\b/m.test(r.tree) && BANNER_RE.test(giraffeSubtree(r.tree)))) return `independent AX verification detected an error banner in the Giraffe ${view}`
    return null
  }
  const terra = (label, prompt) => {
    const res = exec(
      skydiveBin,
      ['--terra', '--app', 'Orca', '--window-id', windowId, '--execute', '--verify-text', 'Workflow Studio', '--max-turns', '6', '--max-actions', '6', prompt],
      { cwd, env: terraEnv, timeout: 90_000 }
    )
    const report = parseLastJson(res.stdout)
    if (res.status !== 0 || report?.state !== 'finished' || report?.verification !== 'text_present') {
      const reason = report?.reason || res.stderr || res.stdout || `exit ${res.status}`
      return { error: `background Terra check failed (${label}): ${sanitizeText(reason)}` }
    }
    return { turns: Number(report.turns) || 0 }
  }
  const scope = 'Work ONLY inside the Giraffe right sidebar panel. Do NOT click dropdown/select pop-up menus or leave the Giraffe panel.'
  let turns = 0

  // View 1: Run Inspector (Terra pinned to the Orca window, then independent AX look).
  const inspectorRun = terra('Run Inspector', [
    scope,
    'If Workflow Studio is open, click its back button to return to the runs view; otherwise click Refresh runs.',
    'If the Browse runs list is showing, open an existing run from it so the Run Inspector (Workflow, Artifacts, Activity tabs) is displayed.',
    'Verify the Run Inspector shows no error banner and report what it shows.'
  ].join(' '))
  if (inspectorRun.error) return { ok: false, error: inspectorRun.error }
  turns += inspectorRun.turns

  // A control counts only if it is present and not reported disabled/inactive.
  const controlActive = (name, label = name) => {
    const { ok, tree } = axTree(name)
    if (!ok) return false
    const lines = axElementLines(tree).filter(l => l.includes(label))
    return lines.length > 0 && lines.some(l => !/\b(disabled|not enabled|inactive|dimmed)\b/i.test(l))
  }
  const missingControls = ['Refresh runs', 'New run', 'Workflow Studio'].filter(name => {
    if (controlActive(name)) return false
    // Before a workspace is configured the panel offers setup instead of New run.
    return !(name === 'New run' && (controlActive('Connect a workspace') || controlActive('Zero-config setup')))
  })
  if (missingControls.length) {
    return { ok: false, error: `independent AX verification failed: Run Inspector controls missing or inactive (${missingControls.join(', ')})` }
  }
  // The run list shares the header controls, so require an Inspector-only tab unless the panel is in setup.
  const inSetup = controlActive('Connect a workspace') || controlActive('Zero-config setup')
  if (!inSetup && !controlActive('Activity')) {
    return { ok: false, error: 'independent AX verification failed: Run Inspector not shown (no run opened; Activity tab missing, run list empty or still in Browse runs)' }
  }
  const inspectorBannerError = bannerError('Run Inspector')
  if (inspectorBannerError) return { ok: false, error: inspectorBannerError }

  // View 2: Workflow Studio.
  const studioRun = terra('Workflow Studio', [
    scope,
    'Click the Workflow Studio icon button to open the studio.',
    'Verify the Workflow Studio diagram renders cleanly with no error banner and report the step count.'
  ].join(' '))
  if (studioRun.error) return { ok: false, error: studioRun.error }
  turns += studioRun.turns

  const heading = axTree('Workflow Studio')
  if (!heading.ok || !hasElement(heading.tree, /Workflow Studio/)) {
    return { ok: false, error: 'independent AX verification failed: Workflow Studio heading absent from live Orca window' }
  }
  // The "Workflow Studio" text also appears in the Inspector, so require Studio-only step controls.
  const stepControls = axTree('Insert before')
  if (!stepControls.ok || !hasElement(stepControls.tree, STUDIO_STEP_RE)) {
    return { ok: false, error: 'independent AX verification failed: Workflow Studio view not shown (step controls missing)' }
  }
  const studioBannerError = bannerError('Workflow Studio')
  if (studioBannerError) return { ok: false, error: studioBannerError }

  return { ok: true, skipped: false, note: `terra live UI ok (window ${windowId}, turns=${turns})` }
}

// Real AX element lines only; CLI status lines such as `N of M elements match "<query>".` are excluded.
export function axElementLines(tree) {
  return String(tree || '').split('\n').filter(l => /^\s*\d+\s+/.test(l) && !/^\s*\d+\s+of\s+\d+\s+elements?\s+match/i.test(l))
}

// Restrict an AX tree to the Giraffe panel subtree(s): a line mentioning Giraffe plus its more-indented descendants.
export function giraffeSubtree(tree) {
  const lines = String(tree || '').split('\n')
  const indent = l => l.length - l.trimStart().length
  const keep = new Set()
  lines.forEach((line, i) => {
    // Only real AX element lines count; CLI status lines such as `No elements match "<query>".` echo the query.
    if (!/^\s*\d+\s+/.test(line) || /^\s*\d+\s+of\s+\d+\s+elements?\s+match/i.test(line)) return
    if (!/\bGiraffe\b/.test(line)) return
    keep.add(i)
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || indent(lines[j]) > indent(line)); j++) keep.add(j)
  })
  return lines.filter((_, i) => keep.has(i)).join('\n')
}

export function parseArgs(argv = []) {
  const args = new Set(argv)
  return {
    skipTerra: args.has('--skip-terra'),
    diagnostics: args.has('--diagnostics') || args.has('--json-diagnostics')
  }
}

function withTiming(note, ms) {
  if (typeof note !== 'string') return note
  return note.endsWith(')') ? `${note.slice(0, -1)}, ${ms}ms)` : `${note} (${ms}ms)`
}

export function runVerificationDetailed({
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
  exec = defaultExec,
  clock = () => Date.now(),
  skipTerra = false
} = {}) {
  const errors = []
  const notes = []
  const checks = []

  const steps = [
    ['validate', () => runValidateStep(cwd, exec)],
    ['plugin_tests', () => runPluginTestsStep(cwd, env, exec)],
    ['chrome_panel', () => runChromePanelStep(cwd, env, exec)],
    ['terra_live_ui', () => runLiveTerraStep({ cwd, env, platform, home, exists, exec, skipTerra }) ]
  ]

  for (const [name, runStep] of steps) {
    const started = clock()
    let outcome
    try {
      outcome = runStep()
    } catch (error) {
      outcome = { ok: false, error: `${name} crashed: ${sanitizeText(error?.message || error)}` }
    }
    const ms = Math.max(0, Math.round(clock() - started))
    if (outcome.ok) {
      notes.push(outcome.skipped ? outcome.note : withTiming(outcome.note, ms))
      checks.push({ name, status: outcome.skipped ? 'skipped' : 'ok', ms })
    } else {
      errors.push(outcome.error)
      checks.push({ name, status: 'failed', ms })
    }
  }

  const pass = errors.length === 0
  const summary = pass
    ? `All verification checks passed: ${notes.join('; ')}.`
    : `Verification failed (${errors.length} error${errors.length === 1 ? '' : 's'}): ${notes.length ? notes.join('; ') + '; ' : ''}${errors[0]}`

  return { result: { pass, summary, errors }, checks }
}

export function runVerification(options = {}) {
  return runVerificationDetailed(options).result
}

export function formatDiagnostics(checks) {
  return JSON.stringify({
    diagnostics: checks.map(c => ({ name: sanitizeText(c.name), status: sanitizeText(c.status), ms: c.ms }))
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const { result, checks } = runVerificationDetailed({ skipTerra: opts.skipTerra })
    if (opts.diagnostics) process.stderr.write(formatDiagnostics(checks) + '\n')
    process.stdout.write(JSON.stringify(result) + '\n')
    process.exit(0)
  } catch (error) {
    const fallback = {
      pass: false,
      summary: `Skydive UI verifier crashed: ${sanitizeText(error?.message || error)}`,
      errors: [sanitizeText(error?.message || error)]
    }
    process.stdout.write(JSON.stringify(fallback) + '\n')
    process.exit(1)
  }
}
