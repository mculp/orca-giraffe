#!/usr/bin/env node
// Retry-hardened runner for the headless Chrome panel test.
// Retries at most once, and only for the transient macOS headless Chrome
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

export function runPanelCheck({ exec = defaultExec, cwd = process.cwd(), env = process.env, timeoutMs = 90_000 } = {}) {
  const attempt = () => exec('bash', ['tests/orca_panel_test.sh'], { cwd, env, timeout: timeoutMs })
  let res = attempt()
  let attempts = 1
  let retried = false
  if (res.status !== 0 && isChromeTeardownFlake(`${res.stdout}\n${res.stderr}`)) {
    res = attempt()
    attempts = 2
    retried = true
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', attempts, retried }
}

function main() {
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const result = runPanelCheck({ cwd })
  if (result.retried) {
    process.stderr.write('run-panel-check: transient Chrome teardown flake detected; retried once\n')
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exit(result.status)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main()
