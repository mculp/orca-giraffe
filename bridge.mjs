import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const BUNDLED_GEMS = ['json_schemer', 'hana', 'regexp_parser', 'simpleidn']
const SYSTEM_MAC_RUBY = '/usr/bin/ruby'

const messages = {
  workflow: 'Check the workflow definition and try again.',
  workflow_conflict: 'The workflow library changed. Reload the latest version before saving.',
  project_unschedulable: 'This project has missing links or circular blockers. Fix them in Linear before launching.',
  configuration: 'Add .giraffe/config.yml or config/orca.json to a local workspace, or configure paths in Settings → Plugins → Giraffe.',
  executable: 'Check the executable paths, permissions and Ruby version (3.3+ required) in Giraffe settings.',
  linear: 'Could not read that issue. Check the identifier and your Linear connection in Orca.',
  ticket: 'The ticket is incomplete or too large. Check the issue in Linear.',
  pull_request: 'Could not read that pull request. Check that it is open in the configured repository and that GitHub CLI is signed in.',
  sensitive: 'Giraffe detected possible credentials. Remove them before continuing.',
  base: 'The base ref is missing. Fetch the target repository or check the configured base.',
  origin: 'The Git push destination does not match the configured GitHub repository.',
  dirty: 'The target checkout has local changes. Commit or set them aside before starting.',
  dry_run: 'This configuration only permits a dry run.',
  changed: 'The ticket, pull request, configuration or base commit changed. Review the updated run before starting.',
  stale: 'This run changed. Refresh the run before trying again.',
  unavailable: 'This action is no longer available. Refresh to see the latest state.',
  project: 'This run was created with different settings. Open it with the original configuration.',
  invalid: 'The request is incomplete. Check your input and try again.',
  interrupted: 'Giraffe recorded the request but did not confirm it. Check local runs before starting again.',
  conflict: 'This request was already used with different inputs. Refresh before continuing.',
  unknown: 'No confirmation arrived. Retry this request or check local runs before creating another run.',
  version: 'Unexpected response. Check your Giraffe version.',
  large: 'This run is too large for the panel. Use giraffe graph in a terminal.',
  read: 'Cannot read this run. Refresh or choose another run.',
  artifact_unavailable: 'The local copy is missing or could not be verified. Refresh the run and try again.',
  artifact_private: 'This artifact contains private or unsupported content. Only its metadata is available.',
  artifact_large: 'This artifact is too large to preview safely.',
  timeout: 'Giraffe took too long to respond. Refresh to retry.',
  init_exists: 'A Giraffe configuration already exists in this workspace.',
  init_unsupported: 'This Giraffe executable does not support repository initialization. Create .giraffe/config.yml manually or use the bundled engine.'
}

export const failure = code => ({ code, error: messages[code] })

export function bundledPaths(pluginDir = PLUGIN_DIR) {
  const cli = join(pluginDir, 'vendor/giraffe-rb/bin/giraffe')
  const libDirs = [
    join(pluginDir, 'vendor/giraffe-rb/lib'),
    ...BUNDLED_GEMS.map(name => join(pluginDir, 'vendor/gems', name, 'lib'))
  ]
  return { cli, libDirs, available: existsSync(cli) && libDirs.every(existsSync) }
}

// Use an explicit environment for each process. Orca resolves Linear itself.
// Neither the controller nor the harness needs the Orca pairing or Linear token.
// Append (never prepend) dirname(ruby) to PATH so Giraffe's Ruby never shadows
// a target repository's mise/rbenv shims during checks or spec runs.
function environment(ruby, keys, source = process.env, { rubylib } = {}) {
  const allow = ['HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', ...keys]
  const env = Object.fromEntries(allow.filter(k => source[k]).map(k => [k, source[k]]))
  // GUI launches can inherit no locale, leaving Ruby's journal reader in US-ASCII.
  // The detached writer must inherit the same UTF-8 locale as the controller.
  if (!/utf-?8$/i.test(env.LC_ALL || env.LANG || '')) {
    env.LC_ALL = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'
  }
  const paths = [
    ...(source.PATH || '/usr/bin:/bin').split(delimiter),
    '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'), '/Applications/Orca.app/Contents/Resources/bin',
    ruby && dirname(ruby)
  ]
  env.PATH = [...new Set(paths.filter(p => p && isAbsolute(p)))].join(delimiter)
  if (rubylib) {
    env.RUBYLIB = Array.isArray(rubylib) ? rubylib.join(delimiter) : rubylib
    for (const isolated of ['BUNDLE_GEMFILE', 'RUBYOPT', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_PATH']) {
      delete env[isolated]
    }
  }
  return env
}

function parseVersion(raw) {
  const match = String(raw || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function supportedVersion(v) {
  return Boolean(v) && (v.major > 3 || (v.major === 3 && v.minor >= 3))
}

function compareRubyVersions(a, b) {
  const a34 = a.major === 3 && a.minor === 4 ? 1 : 0
  const b34 = b.major === 3 && b.minor === 4 ? 1 : 0
  if (a34 !== b34) return b34 - a34
  if (a.major !== b.major) return b.major - a.major
  if (a.minor !== b.minor) return b.minor - a.minor
  return b.patch - a.patch
}

function isSystemMacRuby(candidate, platform = process.platform) {
  if (platform !== 'darwin') return false
  if (candidate === SYSTEM_MAC_RUBY) return true
  try {
    const real = realpathSync(candidate)
    return real === SYSTEM_MAC_RUBY || real.startsWith('/System/Library/Frameworks/Ruby.framework/')
  } catch {
    return false
  }
}

function scanInstallDir(base, tail) {
  if (!existsSync(base)) return []
  try {
    return readdirSync(base)
      .map(entry => join(base, entry, tail))
      .filter(candidate => existsSync(candidate))
  } catch {
    return []
  }
}

function execText(file, args, env, timeout = 2000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: homedir(), env, timeout, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) return reject(error)
      resolve(stdout)
    })
  })
}

export async function probeRuby(candidate, probeEnv) {
  try {
    const out = await execText(candidate, ['-e', 'require "bigdecimal"; print RUBY_VERSION'], probeEnv, 2000)
    const version = parseVersion(out)
    return supportedVersion(version) ? { path: candidate, version } : null
  } catch {
    return null
  }
}

let cachedRuby = undefined

export function resetRubyCache() {
  cachedRuby = undefined
}

export async function discoverRuby({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  probe = probeRuby,
  candidates: explicitCandidates,
  miseWhich
} = {}) {
  const raw = []
  if (explicitCandidates) {
    raw.push(...explicitCandidates)
  } else {
    // 1. mise installs + mise which ruby
    raw.push(...scanInstallDir(join(home, '.local/share/mise/installs/ruby'), 'bin/ruby'))
    if (miseWhich) {
      const fromMise = await miseWhich().catch(() => null)
      if (fromMise) raw.push(fromMise)
    } else {
      const miseEnv = environment(null, [], env)
      const fromMise = await execText('mise', ['which', 'ruby'], miseEnv, 2000).then(s => s.trim()).catch(() => '')
      if (fromMise && isAbsolute(fromMise) && existsSync(fromMise)) raw.push(fromMise)
    }
    // 2. rbenv, asdf, chruby
    raw.push(...scanInstallDir(join(home, '.rbenv/versions'), 'bin/ruby'))
    raw.push(...scanInstallDir(join(home, '.asdf/installs/ruby'), 'bin/ruby'))
    raw.push(...scanInstallDir(join(home, '.rubies'), 'bin/ruby'))
    // 3. Homebrew
    for (const fixed of ['/opt/homebrew/opt/ruby/bin/ruby', '/opt/homebrew/bin/ruby', '/usr/local/opt/ruby/bin/ruby', '/usr/local/bin/ruby']) {
      if (existsSync(fixed)) raw.push(fixed)
    }
    // 4. PATH
    for (const dir of (env.PATH || '').split(delimiter)) {
      if (!dir || !isAbsolute(dir)) continue
      const candidate = join(dir, 'ruby')
      if (existsSync(candidate)) raw.push(candidate)
    }
  }

  // Deduplicate by realpath (when available) and skip macOS system /usr/bin/ruby (2.6).
  const seen = new Set()
  const candidates = []
  for (const candidate of raw) {
    if (!candidate || !isAbsolute(candidate) || isSystemMacRuby(candidate, platform)) continue
    let key = candidate
    try { key = realpathSync(candidate) } catch { /* keep raw path for mock/test candidates */ }
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(candidate)
  }

  const probeEnv = {
    HOME: home,
    TMPDIR: env.TMPDIR || '/tmp',
    PATH: '/usr/bin:/bin',
    LC_ALL: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'
  }
  const results = await Promise.all(candidates.map(candidate => probe(candidate, probeEnv)))
  const valid = results.filter(Boolean).sort((a, b) => compareRubyVersions(a.version, b.version))
  return valid[0]?.path || null
}

async function resolveAutoRuby(force = false) {
  if (force || cachedRuby === undefined) {
    cachedRuby = await discoverRuby()
  }
  return cachedRuby
}

function isRubyScript(file) {
  try {
    const head = readFileSync(file, 'utf8').slice(0, 128)
    return /^#!.*\bruby\b/.test(head.split('\n')[0] || '')
  } catch {
    return false
  }
}

// No shell. Ticket text and operator answers are data, never arguments.
// Ignore EPIPE on stdin when a child has already exited. Its callback reports the failure.
function invoke(file, args, env, { signal, timeout, body }) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: homedir(), env, signal, timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(Object.assign(error, { stderr }))
        try { resolve(JSON.parse(stdout)) } catch { reject(new Error('invalid response')) }
      })
    child.stdin?.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin?.end(body && JSON.stringify(body))
  })
}

export async function issueFromOrca(reference, signal) {
  const args = ['linear', 'issue', reference, '--environment', 'local', '--json']
  const env = environment(null, ['ORCA_USER_DATA_PATH'])
  const reply = await invoke('orca', args, env, { signal, timeout: 30000 })
  const { issue, meta } = reply.result ?? {}
  if (!reply.ok || !issue?.identifier || !issue.title || meta?.partial) throw new Error('linear')
  return { id: issue.identifier, title: issue.title, description: issue.description ?? '', url: issue.url }
}

function projectMatch(project, reference, slug) {
  const url = String(project?.url || '').toLowerCase()
  const target = reference.toLowerCase()
  return url === target || url.endsWith('/project/' + slug.toLowerCase()) || String(project?.id || '').toLowerCase() === slug.toLowerCase()
}

function relationBlockers(identifier, relations = []) {
  const out = []
  for (const rel of relations) {
    const type = String(rel?.type || '').toLowerCase()
    const other = rel?.relatedIssue?.identifier ?? rel?.issue?.identifier ?? rel?.identifier ?? null
    if (type === 'blocks') out.push({ blocker: identifier, blocked: other })
    else if (type === 'blocked_by' || type === 'blockedby') out.push({ blocker: other, blocked: identifier })
  }
  return out
}

export async function projectFromOrca(reference, signal) {
  const env = environment(null, ['ORCA_USER_DATA_PATH'])
  const slug = reference.split('/project/')[1]?.split(/[/?#]/)[0] || reference
  const listed = await invoke('orca', ['linear', 'project', 'list', '--environment', 'local', '--json'], env, { signal, timeout: 30000 })
  const project = (listed.result?.projects || []).find(item => projectMatch(item, reference, slug))
  if (!listed.ok || !project?.id) throw new Error('linear')
  const rawIssues = []
  let cursor = null
  for (let page = 0; page < 50; page++) {
    const args = ['linear', 'list-issues', '--project', project.id, '--environment', 'local', '--json', ...(cursor ? ['--cursor', cursor] : [])]
    const reply = await invoke('orca', args, env, { signal, timeout: 30000 })
    if (!reply.ok || reply.result?.meta?.partial) throw new Error('linear')
    rawIssues.push(...(reply.result?.issues || []))
    cursor = reply.result?.meta?.hasMore ? reply.result?.meta?.nextCursor : null
    if (!cursor) break
  }
  const milestones = new Map()
  const issues = []
  const blockers = []
  for (const item of rawIssues) {
    const detail = await invoke('orca', ['linear', 'issue', item.identifier, '--relations', '--environment', 'local', '--json'], env, { signal, timeout: 30000 })
    const full = detail.ok ? (detail.result?.issue || item) : item
    const ms = full.projectMilestone || item.projectMilestone || null
    if (ms?.id) {
      if (!milestones.has(ms.id)) milestones.set(ms.id, { id: ms.id, name: ms.name || ms.id, issue_ids: [] })
      milestones.get(ms.id).issue_ids.push(item.identifier)
    }
    issues.push({
      id: item.identifier, title: item.title, description: full.description ?? item.description ?? '',
      url: item.url, milestone_id: ms?.id || null
    })
    blockers.push(...relationBlockers(item.identifier, full.relations || detail.result?.relations || []))
  }
  const deduped = [...new Map(blockers.map(e => [e.blocker + '->' + e.blocked, e])).values()]
  return {
    project: { id: project.id, name: project.name, url: project.url },
    milestones: [...milestones.values()],
    unassigned_issue_ids: issues.filter(i => !i.milestone_id).map(i => i.id),
    issues, blockers: deduped
  }
}

// What the engine says when a scope ruling inside an answer cannot be used. These name only the ticket's own clauses
// and the text just typed, so the person can correct the answer. Every other message keeps its generic wording.
const ANSWER_PROBLEM = /^(?:unknown scope clause |unknown alternative |use scope choose CLAUSE |scope directives (?:require|need) |one scope directive per clause )/

export function answerProblem(message) {
  if (typeof message !== 'string' || !ANSWER_PROBLEM.test(message)) return null
  const text = message
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/(^|[\s("'`:;,=])(?:~|\/[^\s\/),;"'`]+)\/[^\s),;"'`]*/g, '$1<path>')
    .replace(/\s+/g, ' ').trim()
  const line = text.length > 600 ? text.slice(0, 599).trimEnd() + '…' : text
  return line.charAt(0).toUpperCase() + line.slice(1) + (/[.…]$/.test(line) ? '' : '.')
}

// Never forward stdout diagnostics, the command line, host paths or stderr.
function refusal(error, fallback, action) {
  if (error.code === 'ENOENT' || error.code === 'EACCES') return failure('executable')
  if (error.killed) return failure(fallback === 'unknown' ? 'unknown' : 'timeout')
  let details
  try { details = JSON.parse(error.stderr) } catch { return failure(fallback) }
  if (['workflow', 'workflow_conflict'].includes(details?.code) && typeof details.error === 'string' &&
      details.error.length <= 150 && !/[\\/\r\n]/.test(details.error)) {
    // Forward where the problem is (a stage or a connection) so the panel can mark it. Anything else is dropped.
    const place = details.location
    const known = place && typeof place === 'object' && Object.keys(place).length === 1 &&
      ['stage', 'edge'].some(key => typeof place[key] === 'string' && /^[A-Za-z0-9>_-]{1,120}$/.test(place[key]))
    return known ? { code: details.code, error: details.error, location: place } : { code: details.code, error: details.error }
  }
  if (Object.hasOwn(messages, details?.code)) return failure(details.code)
  const message = details?.error || ''
  const problem = action === 'answer' && answerProblem(message)
  if (problem) return { code: 'invalid', error: problem }
  if (/^stale revision|stale candidate|candidate mismatch/i.test(message)) return failure('stale')
  if (/^state was not stored:/i.test(message)) return failure('sensitive')
  if (/^request interrupted/.test(message)) return failure('interrupted')
  if (/^request ID already used/.test(message)) return failure('conflict')
  if (/^(?:invalid|ambiguous) option:/.test(message)) return failure('version')
  if (/already exists\b/i.test(message)) return failure('init_exists')
  if (/^(?:--(?:extra-turns|keep-edits|discard-edits|max-build-attempts|max-model-calls|max-run-seconds)|a human approval needs|an answer cannot be empty|at least one answer is required|duplicate question)/i.test(message)) return failure('invalid')
  if (/^(this run already|no open question|run cancelled|a published run)/i.test(message)) return failure('unavailable')
  return failure(fallback)
}

const reading = action => ['observe', 'artifact', 'review', 'workflows', 'validate_workflow', 'catalog_nodes', 'propose_edit', 'doctor', 'init_preview'].includes(action)
const pullRequestReview = query => query?.action === 'review' && Boolean(query.pull_request)
const ghCredentials = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']
const credentials = ['SSH_AUTH_SOCK', ...ghCredentials, 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'TEMPER_TOKEN']

export function controllerEnvironment(ruby, query, source = process.env, options = {}) {
  const extra = pullRequestReview(query) ? ghCredentials
    : reading(query?.action) || ['save_workflow', 'init_write'].includes(query?.action) ? [] : credentials
  if (options.bundled) {
    const libDirs = options.libDirs || bundledPaths().libDirs
    return environment(ruby, ['SHELL', 'GIRAFFE_PACK_PATH', ...extra], source, { rubylib: libDirs })
  }
  return environment(ruby, ['GEM_HOME', 'GEM_PATH', 'SHELL', 'BUNDLE_PATH', 'GIRAFFE_PACK_PATH', ...extra], source)
}

export function controllerOptions(action, signal, query) {
  if (action === 'review' && query?.pull_request) return { signal, timeout: 30000 }
  if (reading(action)) return { signal, timeout: 12000 }
  // Each backend upload has its own deadline. Catching up many journal
  // entries can take longer than the panel waits for the controller.
  if (['sync', 'answer', 'approve', 'request_changes', 'cancel'].includes(action)) return { timeout: 0 }
  return { timeout: 60000 }
}

export const resumeCaps = { max_build_attempts: 20, max_model_calls: 500, max_run_seconds: 86400 }
const raisesCaps = query => query?.action === 'resume' && Object.keys(resumeCaps).some(key => query[key] !== undefined)

// The engine's JSON control request ignores the run limits; only its resume command records them.
export function resumeArguments(query, config) {
  const flags = ['--config', config, '--background', '--request-id', query.request_id, '--expected-revision', String(query.revision)]
  if (query.keep_edits) flags.push('--keep-edits')
  if (query.discard_edits) flags.push('--discard-edits')
  for (const key of ['extra_turns', ...Object.keys(resumeCaps)]) {
    if (query[key] !== undefined) flags.push('--' + key.replaceAll('_', '-'), String(query[key]))
  }
  return ['resume', query.id, ...flags]
}

export async function execute(paths, query, args, signal) {
  if (raisesCaps(query)) {
    if (!paths.configPath) return failure('configuration')
    // The command does not apply the control request's admission rules, so check them against a fresh snapshot. A newer
    // revision passes through: the engine then replays this request's receipt or reports the run as changed.
    const seen = await run(paths, { action: 'observe', id: query.id }, [], signal)
    if (seen?.error) return seen
    const { revision, actions = [] } = seen.run || {}
    if (!actions.length) return failure('unavailable')
    if (revision === query.revision && !actions.includes('resume')) return failure('unavailable')
  }
  return run(paths, query, args, signal)
}

async function run(paths, query, args, signal) {
  const bundled = bundledPaths()
  const useBundled = !paths.giraffePath || paths.giraffePath === bundled.cli
  const cli = paths.giraffePath || (bundled.available ? bundled.cli : '')
  if (!cli) return failure('configuration')
  const { configPath: config, runsDir: root } = paths
  const checking = reading(query.action)
  const initAction = query.action === 'init_preview' || query.action === 'init_write'

  let ruby = paths.rubyPath || ''
  let autoDiscovered = false
  if (!ruby && (useBundled || isRubyScript(cli))) {
    ruby = await resolveAutoRuby() || ''
    autoDiscovered = true
    if (!ruby && useBundled) return failure('executable')
  }

  const runOnce = async rubyBin => {
    const command = raisesCaps(query)
    const argv = initAction ? ['control'] :
      command ? resumeArguments(query, config) :
      config ? ['control', '--config', config] :
        query.action === 'restore' ? ['restore', query.run_id, '--context', query.context, ...(query.ticket ? ['--ticket', query.ticket] : []), '--destination', join(root, 'restored', query.run_id)] :
          [query.action, ...args, '--runs-dir', root]
    if (rubyBin) argv.unshift(cli)
    const env = controllerEnvironment(rubyBin || null, query, process.env, useBundled ? { bundled: true, libDirs: bundled.libDirs } : {})
    const result = await invoke(rubyBin || cli, argv, env, {
      ...controllerOptions(query.action, signal, query), body: !command && (config || initAction) ? query : undefined
    })
    if (Buffer.byteLength(JSON.stringify(result)) > 950000) return failure('large')
    return result
  }

  try {
    return await runOnce(ruby)
  } catch (error) {
    if (autoDiscovered && error.code === 'ENOENT') {
      const fresh = await resolveAutoRuby(true)
      if (fresh && fresh !== ruby) {
        try { return await runOnce(fresh) } catch (retryError) { error = retryError }
      }
    }
    if (query.action === 'artifact') return refusal(error, 'artifact_unavailable')
    if (initAction) {
      const refused = refusal(error, 'init_unsupported')
      if (['configuration', 'invalid', 'init_unsupported', 'version'].includes(refused.code)) {
        return { ...failure('init_unsupported'), unsupported: true }
      }
      return refused
    }
    return refusal(error, !checking ? 'unknown' : query.action === 'observe' && query.id ? 'read' : 'configuration', query.action)
  }
}
