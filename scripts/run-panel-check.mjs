#!/usr/bin/env node
// Retry-hardened runner for the headless Chrome panel test.
// Retries up to `retries` times (default 2, max 5), and only for the transient macOS headless Chrome
// teardown flake. Genuine JS/console/assertion failures are never retried.
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CHROME_FLAKE_PATTERN = /Teardown watchdog expired|CVDisplayLinkCreateWithCGDisplay failed/i

export function isChromeTeardownFlake(text) {
  return CHROME_FLAKE_PATTERN.test(String(text || ''))
}

export function defaultExec(cmd, args, opts = {}) {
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

const MAX_RETRIES = 5
const USAGE = 'usage: run-panel-check [--retries <0-5>]'

function validateRetries(retries) {
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    throw new RangeError(`retries must be an integer from 0 to ${MAX_RETRIES}`)
  }
  return retries
}

export function runPanelCheck({ exec = defaultExec, cwd = process.cwd(), env = process.env, timeoutMs = 90_000, retries = 2 } = {}) {
  validateRetries(retries)
  const attempt = () => exec('bash', ['tests/orca_panel_test.sh'], { cwd, env, timeout: timeoutMs })
  let res = attempt()
  let attempts = 1
  while (attempts < 1 + retries && res.status !== 0 && isChromeTeardownFlake(`${res.stdout}\n${res.stderr}`)) {
    res = attempt()
    attempts += 1
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', attempts, retried: attempts > 1 }
}

export function parseArgs(argv = []) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    let raw
    if (arg === '--retries') {
      if (i + 1 >= argv.length) throw new Error(`--retries requires a value from 0 to ${MAX_RETRIES}\n${USAGE}`)
      raw = argv[++i]
    } else if (arg.startsWith('--retries=')) {
      raw = arg.slice('--retries='.length)
    } else {
      throw new Error(`unknown argument: ${arg}\n${USAGE}`)
    }
    if (!/^\d+$/.test(raw) || Number(raw) > MAX_RETRIES) {
      throw new Error(`invalid --retries value "${raw}": must be a whole number from 0 to ${MAX_RETRIES}\n${USAGE}`)
    }
    opts.retries = Number(raw)
  }
  return opts
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`run-panel-check: ${error.message}\n`)
    process.exit(2)
  }
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const result = runPanelCheck({ cwd, ...opts })
  if (result.retried) {
    const n = result.attempts - 1
    process.stderr.write(`run-panel-check: transient Chrome teardown flake detected; retried ${n} ${n === 1 ? 'time' : 'times'}\n`)
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exit(result.status)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main()
