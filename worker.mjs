import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { bundledPaths, execute, failure, issueFromOrca, projectFromOrca, resumeCaps } from './bridge.mjs'
import { pullRequest } from './panel/pull-request.mjs'
import { isBuiltin } from './panel/studio-model.mjs'
import { ExportError, POLICY_KEYS, exportChoices, upsertWorkflowYaml } from './panel/workflow-yaml.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const repository = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/
const identifier = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/
const adoptWorkflow = 'adopt-pr'
const authoring = ['workflows', 'validate_workflow', 'save_workflow']
const inspections = ['observe', 'artifact', 'doctor']
const initActions = ['init_preview', 'init_write']
const edits = ['catalog_nodes', 'propose_edit', 'confirm_edit']
const methods = [...inspections, ...initActions, 'restore', 'review', 'start', 'project_tick', 'answer', 'approve', 'request_changes', 'resume', 'promote', 'cancel', 'sync', ...edits, ...authoring, 'export_workflow']

export const CONFIG_CANDIDATES = [
  '.giraffe/config.yml',
  '.giraffe/config.yaml',
  '.giraffe/config.json',
  'giraffe.json',
  'config/orca.json'
]

function short(value, limit) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit) throw new Error('Invalid edit')
}

function only(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !keys.includes(key))) throw new Error('Unexpected field')
}

function validId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid ID')
}

// Strict argv for optional read-only runs directory.
export function argumentsFor(input) {
  only(input, ['id', 'after'])
  const { id, after } = input
  if (id === undefined && after === undefined) return []
  validId(id)
  if (after === undefined) return [id]
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid cursor')
  return [id, '--after', String(after)]
}

function ticketReference(input) {
  if (typeof input !== 'string' || input.length > 1024) throw new Error('Invalid ticket')
  const value = input.trim()
  if (identifier.test(value.toUpperCase())) return { kind: 'issue', reference: value.toUpperCase(), key: value.toUpperCase() }
  const issueMatch = value.match(/^https:\/\/linear\.app\/([a-z0-9_-]+)\/issue\/([a-z][a-z0-9_]*-[1-9][0-9]*)(?:[/?#]\S*)?$/i)
  if (issueMatch) {
    const key = issueMatch[2].toUpperCase()
    return { kind: 'issue', reference: 'https://linear.app/' + issueMatch[1] + '/issue/' + key, key }
  }
  const projectMatch = value.match(/^https:\/\/linear\.app\/([a-z0-9_-]+)\/project\/([a-z0-9][a-z0-9_-]*)(?:[/?#]\S*)?$/i)
  if (!projectMatch) return null
  return { kind: 'project', reference: 'https://linear.app/' + projectMatch[1] + '/project/' + projectMatch[2], key: projectMatch[2] }
}

function subjectFor(input, workflowId) {
  if (typeof input !== 'string' || input.length > 1024) throw new Error('Invalid ticket')
  const pr = pullRequest(input)
  if (pr) {
    if (workflowId !== adoptWorkflow) return { mismatch: 'Use Adopt PR to review a pull request.' }
    return { pr }
  }
  const linear = ticketReference(input)
  if (!linear) throw new Error(workflowId === adoptWorkflow ? 'Invalid pull request' : 'Invalid Linear link')
  if (workflowId === adoptWorkflow) return { mismatch: 'Adopt PR requires a pull request.' }
  return linear
}

const templateFields = ['id', 'name', 'scope', 'parent', 'version', 'finish', 'nodes', 'settings', 'project_mode', 'edges', 'removed', 'loops', 'skips']
const commonNodeFields = ['id', 'kind', 'name', 'before', 'after']
const nodeFields = {
  approval: [...commonNodeFields, 'prompt'],
  question: [...commonNodeFields, 'prompt'],
  review: [...commonNodeFields, 'prompt', 'model', 'budget'],
  check: [...commonNodeFields, 'check'],
  tool: [...commonNodeFields, 'tool', 'inputs'],
  custom: [...commonNodeFields, 'prompt']
}
const modelOptions = ['model', 'budget', 'prompt']
const stageSettings = {
  TRIAGE: modelOptions,
  INVESTIGATE: [...modelOptions, 'enabled'],
  REPRODUCE: modelOptions,
  PLAN: [...modelOptions, 'required_sections', 'output_format', 'tools'],
  BUILD: modelOptions,
  VERIFY: modelOptions,
  PUBLISH: modelOptions,
  'DESC-SYNC': ['prompt', 'attach_proof', 'evidence_sources', 'proof_format', 'tools']
}

// Exported so parity tests keep the worker boundary aligned with Giraffe's Ruby contract.
export const workflowSchema = { templateFields, nodeFields, stageSettings }

function checkToolInputs(inputs) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('Invalid template')
  for (const binding of Object.values(inputs)) {
    only(binding, ['value', 'from'])
    if (binding.from !== undefined) only(binding.from, ['node', 'output'])
  }
}

function workflowRequest(action, input) {
  if (action === 'workflows') return only(input, ['target'])
  only(input, action === 'save_workflow' ? ['template', 'revision', 'target'] : ['template', 'target'])
  if (action === 'save_workflow' && !/^[0-9a-f]{64}$/.test(input.revision)) throw new Error('Missing library revision')
  const { template } = input
  only(template, templateFields)
  if (template.project_mode !== undefined && !['prototype', 'stack'].includes(template.project_mode)) throw new Error('Invalid project mode')
  if (!Array.isArray(template.nodes) || template.nodes.length > 24 || Buffer.byteLength(JSON.stringify(template)) > 49152) throw new Error('Invalid template')
  // The graph additions are optional. Giraffe judges their content; the worker only fixes their shape.
  for (const key of ['edges', 'removed', 'loops', 'skips']) {
    if (template[key] !== undefined && (!Array.isArray(template[key]) || template[key].length > 64)) throw new Error('Invalid template')
  }
  for (const stage of template.removed || []) if (typeof stage !== 'string') throw new Error('Invalid template')
  for (const edge of template.edges || []) only(edge, ['from', 'to'])
  for (const entry of template.loops || []) only(entry, ['trigger', 'target', 'exit', 'retries'])
  for (const entry of template.skips || []) only(entry, ['node', 'reason'])
  for (const node of template.nodes) {
    if (!Object.hasOwn(nodeFields, node?.kind)) throw new Error('Invalid template')
    only(node, nodeFields[node.kind])
    if (node.kind === 'tool' && node.inputs !== undefined) checkToolInputs(node.inputs)
  }
  only(template.settings, Object.keys(stageSettings))
  for (const [stage, options] of Object.entries(template.settings)) only(options, stageSettings[stage])
}

function validate(action, input) {
  if (action === 'observe') return { args: argumentsFor(input) }
  if (action === 'doctor') {
    only(input || {}, [])
    return {}
  }
  if (action === 'init_preview' || action === 'init_write') {
    only(input || {}, action === 'init_write' ? ['workspace_id', 'force'] : ['workspace_id'])
    const wid = input?.workspace_id
    if (wid !== undefined && wid !== null && (typeof wid !== 'string' || !wid.trim() || wid.length > 256)) {
      throw new Error('Invalid workspace ID')
    }
    if (action === 'init_write' && input?.force !== undefined && typeof input.force !== 'boolean') {
      throw new Error('Invalid force option')
    }
    return {}
  }
  if (action === 'artifact') {
    only(input, ['id', 'artifact_id'])
    validId(input.id)
    validId(input.artifact_id)
    return { args: [input.id, input.artifact_id] }
  }
  if (authoring.includes(action)) {
    if (input.target !== undefined && (typeof input.target !== 'string' || !/^[0-9a-f]{16}$/.test(input.target))) throw new Error('Invalid target')
    workflowRequest(action, input)
    return {}
  }
  if (action === 'export_workflow') {
    only(input, ['id', 'destination', 'revision', 'target'])
    if (input.target !== undefined && (typeof input.target !== 'string' || !/^[0-9a-f]{16}$/.test(input.target))) throw new Error('Invalid target')
    if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.id)) throw new Error('Invalid workflow ID')
    if (input.destination !== undefined && !['workflow', 'config'].includes(input.destination)) throw new Error('Invalid destination')
    if (input.destination !== undefined && (typeof input.revision !== 'string' || !/^[0-9a-f]{64}$/.test(input.revision))) {
      throw new Error('Missing library revision')
    }
    return {}
  }
  if (action === 'restore') {
    only(input, ['run_id', 'context', 'ticket'])
    validId(input.run_id)
    if (typeof input.context !== 'string' || !/^[+@A-Za-z0-9._/-]{1,128}$/.test(input.context.trim()) || input.context.includes('..')) {
      throw new Error('Invalid Temper context')
    }
    if (input.ticket !== undefined && input.ticket !== '' && (typeof input.ticket !== 'string' || !identifier.test(input.ticket.trim().toUpperCase()))) {
      throw new Error('Invalid ticket')
    }
    return {}
  }
  if (action === 'project_tick') {
    only(input, ['id'])
    validId(input.id)
    return {}
  }
  if (action === 'review' || action === 'start') {
    only(input, action === 'review' ? ['issue', 'workflow_id', 'target'] : ['issue', 'request_id', 'fingerprint', 'workflow_id', 'target'])
    if (input.target !== undefined && (typeof input.target !== 'string' || !/^[0-9a-f]{16}$/.test(input.target))) throw new Error('Invalid target')
    if (input.workflow_id !== undefined && (typeof input.workflow_id !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.workflow_id))) throw new Error('Invalid workflow ID')
    if (action === 'start') {
      validId(input.request_id)
      if (typeof input.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(input.fingerprint)) throw new Error('Missing review')
    }
    return subjectFor(input.issue, input.workflow_id)
  }
  const fields = ['id', 'revision', 'request_id']
  if (action === 'resume') fields.push('keep_edits', 'discard_edits', 'extra_turns', ...Object.keys(resumeCaps))
  if (action === 'approve' || action === 'request_changes') {
    fields.push('question_id')
    if (typeof input?.question_id !== 'string' || !input.question_id.startsWith('workflow-')) throw new Error('Invalid approval')
    if (action === 'request_changes') fields.push('note')
  }
  if (edits.includes(action)) fields.push('node_type', 'before', 'text', 'expected_revision')
  only(input, action === 'answer' ? [...fields, 'question_id', 'answer', 'answers'] : fields)
  if (action === 'resume') {
    for (const key of ['keep_edits', 'discard_edits']) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error('Invalid recovery option')
    }
    if (input.keep_edits && input.discard_edits) throw new Error('Invalid recovery option')
    if (input.extra_turns !== undefined && (!Number.isSafeInteger(input.extra_turns) || input.extra_turns <= 0 || input.extra_turns > 200)) {
      throw new Error('Invalid extra turns')
    }
    for (const [key, ceiling] of Object.entries(resumeCaps)) {
      if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key] <= 0 || input[key] > ceiling)) {
        throw new Error('Invalid run limit')
      }
    }
  }
  if (action === 'request_changes' && input.note !== undefined) short(input.note, 4096)
  if (edits.includes(action)) {
    for (const key of ['node_type', 'before', 'text']) if (input[key] !== undefined) short(input[key], 512)
    // A sentence is a complete request; it cannot be mixed with the structured fields.
    if (input.text !== undefined && (input.node_type !== undefined || input.before !== undefined)) throw new Error('Invalid edit')
    if (input.expected_revision !== undefined && (!Number.isSafeInteger(input.expected_revision) || input.expected_revision <= 0)) {
      throw new Error('Invalid revision')
    }
  }
  validId(input.id)
  validId(input.request_id)
  if (!Number.isSafeInteger(input.revision) || input.revision <= 0) throw new Error('Invalid revision')
  if (action === 'answer') {
    if (input.answers !== undefined) {
      if (input.question_id !== undefined || input.answer !== undefined) throw new Error('Invalid answer')
      if (!Array.isArray(input.answers) || !input.answers.length || input.answers.length > 50) throw new Error('Invalid answer')
      const seen = new Set()
      let total = 0
      for (const item of input.answers) {
        only(item, ['question_id', 'answer'])
        if (typeof item.question_id !== 'string' || !item.question_id.trim() || seen.has(item.question_id) ||
            typeof item.answer !== 'string' || !item.answer.trim() || Buffer.byteLength(item.answer) > 16384) {
          throw new Error('Invalid answer')
        }
        seen.add(item.question_id)
        total += Buffer.byteLength(item.answer)
      }
      if (total > 262144) throw new Error('Invalid answer')
    } else if (typeof input.question_id !== 'string' || !input.question_id ||
        typeof input.answer !== 'string' || !input.answer.trim() || Buffer.byteLength(input.answer) > 16384) {
      throw new Error('Invalid answer')
    }
  }
  return {}
}

function validTruncated(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.length <= 64 &&
    entries.every(([k, v]) => typeof k === 'string' && k.length > 0 && k.length <= 128 && Number.isSafeInteger(v) && v > 0)
}

function validClauseStatements(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.length <= 200 &&
    Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024 &&
    entries.every(([k, v]) => typeof k === 'string' && k.length > 0 && k.length <= 128 && typeof v === 'string' && v.length > 0 && v.length <= 2048)
}

export function checkedArtifact(result, query) {
  if (result?.error) {
    const known = ['artifact_private', 'artifact_large', 'timeout', 'executable', 'configuration', 'version']
    return failure(known.includes(result.code) ? result.code : 'artifact_unavailable')
  }
  if (result?.schema_version !== 1 || result.run_id !== query.id || result.artifact_id !== query.artifact_id ||
      typeof result.family !== 'string' || typeof result.content_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(result.content_sha256) ||
      !Number.isSafeInteger(result.content_bytes) || result.content_bytes < 1 || typeof result.limited !== 'boolean' ||
      !result.content || typeof result.content !== 'object' || Array.isArray(result.content) ||
      !Object.keys(result.content).length || Buffer.byteLength(JSON.stringify(result.content)) > 60 * 1024) return failure('version')
  const { schema_version, run_id, artifact_id, family, content_sha256, content_bytes, content, limited, truncated, clause_statements } = result
  const extra = {}
  if (truncated !== undefined) {
    if (!validTruncated(truncated)) return failure('version')
    extra.truncated = truncated
  }
  if (clause_statements !== undefined) {
    if (!validClauseStatements(clause_statements)) return failure('version')
    extra.clause_statements = clause_statements
  }
  return { schema_version, run_id, artifact_id, family, content_sha256, content_bytes, content, limited, ...extra }
}

function checkedPullRequestReview(result, expected) {
  const pr = result?.pull_request
  if (!result?.project || typeof result.project !== 'object' || Array.isArray(result.project) ||
      typeof result.project.github_repo !== 'string' ||
      result.workflow?.id !== adoptWorkflow || result.ticket?.id !== 'PR-' + expected.number ||
      typeof result.ticket?.title !== 'string' || !result.ticket.title ||
      !uuid.test(result.request_id) || !/^[0-9a-f]{64}$/.test(result.fingerprint) ||
      !pr || typeof pr !== 'object' || Array.isArray(pr) ||
      pr.number !== expected.number || typeof pr.repository !== 'string' ||
      !repository.test(pr.repository) || /\/\.{1,2}$/.test(pr.repository) ||
      pr.repository.toLowerCase() !== result.project.github_repo.toLowerCase() ||
      (expected.repository && pr.repository.toLowerCase() !== expected.repository.toLowerCase()) ||
      typeof pr.base_sha !== 'string' || !sha.test(pr.base_sha) ||
      typeof pr.head_sha !== 'string' || !sha.test(pr.head_sha) ||
      result.base_sha !== pr.head_sha ||
      typeof pr.base_ref !== 'string' || !pr.base_ref ||
      typeof pr.head_ref !== 'string' || !pr.head_ref) return failure('version')
  const { number, repository: repo, base_sha, head_sha, base_ref, head_ref } = pr
  return {
    project: result.project,
    ticket: { id: result.ticket.id, title: result.ticket.title },
    workflow: result.workflow,
    base_sha: result.base_sha,
    pull_request: { number, repository: repo, base_sha, head_sha, base_ref, head_ref },
    fingerprint: result.fingerprint,
    request_id: result.request_id
  }
}

export function sanitizeDoctorText(value, { configPath = '', rootPath = '', gitRoot = '' } = {}) {
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (!text) return null
  const relConfig = configPath && rootPath && configPath.startsWith(rootPath + '/')
    ? configPath.slice(rootPath.length + 1)
    : configPath ? basename(configPath) : ''
  if (configPath) text = text.replaceAll(configPath, relConfig)
  if (rootPath) {
    text = text.replaceAll(rootPath + '/', '')
    text = text.replaceAll(rootPath, '.')
  }
  if (gitRoot && gitRoot !== rootPath) {
    const rootName = basename(gitRoot) || 'git-root'
    text = text.replaceAll(gitRoot + '/', rootName + '/')
    text = text.replaceAll(gitRoot, rootName)
  }
  // Never leak any remaining absolute host paths (e.g. /Users/..., /tmp/..., /private/..., /var/...).
  text = text.replace(/(^|[\s("'])\/(?:[^\s),;"']+\/)+([^\s),;"']+)/g, '$1$2')
  text = text.replace(/(^|[\s("'])\/(?:Users|home|private|tmp|var|opt|Volumes)\b[^\s),;"']*/g, '$1<path>')
  return text.trim() || null
}

export function sanitizeDoctorChecks(result, context = {}) {
  if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean' || !Array.isArray(result.checks)) return null
  const statuses = new Set(['pass', 'warn', 'fail'])
  const checks = []
  for (const raw of result.checks.slice(0, 24)) {
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' && /^[a-z0-9_-]{1,64}$/i.test(raw.id) ? raw.id : null
    const status = typeof raw.status === 'string' && statuses.has(raw.status) ? raw.status : null
    const summary = sanitizeDoctorText(raw.summary, context)
    if (!id || !status || !summary) continue
    const detail = sanitizeDoctorText(raw.detail, context)
    const fix = sanitizeDoctorText(raw.fix, context)
    checks.push({ id, status, summary, detail: detail === '.' ? null : detail, fix })
  }
  return checks.length ? { ok: result.ok, checks } : null
}

const publicWorkspace = w => ({
  id: String(w.id),
  name: String(w.name || basename(w.path || '')),
  branch: w.branch ? String(w.branch) : null,
  ...(w.project ? { project: String(w.project) } : {})
})

const publicWorkspaceWithFocus = w => ({ ...publicWorkspace(w), focused: Boolean(w.focused) })

function sanitizeCommand(cmd) {
  if (!Array.isArray(cmd) || !cmd.length || cmd.length > 32) return null
  if (!cmd.every(part => typeof part === 'string' && part.length <= 512)) return null
  return cmd.slice()
}

function sanitizeCommandList(list) {
  if (!Array.isArray(list)) return []
  return list.slice(0, 12).map(sanitizeCommand).filter(Boolean)
}

function sanitizeSubdir(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed || trimmed.length > 256 || isAbsolute(trimmed)) return null
  if (trimmed.split('/').some(seg => !seg || seg === '.' || seg === '..')) return null
  return trimmed
}

function sanitizeRepoRootName(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const name = basename(value.trim())
  return name && name !== '.' && name !== '..' && name.length <= 150 ? name : null
}

// Init reports what the person should fix by hand, such as a missing .gitignore entry.
function sanitizeInitWarnings(list, context) {
  if (!Array.isArray(list)) return []
  const lines = list.map(item => sanitizeDoctorText(item, context)).filter(Boolean)
  return [...new Set(lines)].slice(0, 12).map(line => line.length > 600 ? line.slice(0, 599).trimEnd() + '…' : line)
}

export function sanitizeInitResult(action, result, workspace) {
  if (result?.error) return result
  if (!result || typeof result !== 'object' || result.ok !== true ||
      typeof result.yaml !== 'string' || Buffer.byteLength(result.yaml) > 32768 ||
      !result.detected || typeof result.detected !== 'object' || Array.isArray(result.detected)) {
    return failure('version')
  }
  const rawConfigPath = typeof result.config_path === 'string' ? result.config_path : ''
  const raw = result.detected
  const context = {
    configPath: rawConfigPath,
    rootPath: workspace.rootPath || '',
    gitRoot: typeof raw.git_root === 'string' ? raw.git_root : ''
  }
  let relConfig = '.giraffe/config.yml'
  if (rawConfigPath && workspace.rootPath) {
    const rel = relative(workspace.rootPath, rawConfigPath)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) relConfig = rel
  }
  const repoSubdir = sanitizeSubdir(raw.repo_subdir)
  const monorepoRoot = repoSubdir ? sanitizeRepoRootName(raw.git_root) : null
  const detected = {
    stack: typeof raw.stack === 'string' && raw.stack.trim() ? raw.stack.trim().slice(0, 40) : 'unknown',
    checks: sanitizeCommandList(raw.checks),
    lint: sanitizeCommandList(raw.lint),
    spec_command: sanitizeCommand(raw.spec_command),
    base: typeof raw.base === 'string' && raw.base.trim() ? raw.base.trim().slice(0, 128) : 'main',
    pr_base: typeof raw.pr_base === 'string' && raw.pr_base.trim() ? raw.pr_base.trim().slice(0, 128) : 'main',
    github_repo: typeof raw.github_repo === 'string' && raw.github_repo.trim() ? raw.github_repo.trim().slice(0, 150) : null,
    runner: typeof raw.runner === 'string' && raw.runner.trim() ? raw.runner.trim().slice(0, 64) : 'claude',
    available_runners: Array.isArray(raw.available_runners)
      ? raw.available_runners.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim().slice(0, 40)).slice(0, 10)
      : [],
    runner_note: sanitizeDoctorText(raw.runner_note, context),
    instructions: Array.isArray(raw.instructions)
      ? raw.instructions.filter(i => typeof i === 'string' && i.trim() && !isAbsolute(i) && i.length <= 256).slice(0, 12)
      : [],
    ...(repoSubdir ? { repo_subdir: repoSubdir } : {}),
    ...(monorepoRoot ? { monorepo_root: monorepoRoot } : {}),
    ...(typeof raw.ruby_version === 'string' && raw.ruby_version.trim() ? { ruby_version: raw.ruby_version.trim().slice(0, 40) } : {}),
    ...(typeof raw.node_version === 'string' && raw.node_version.trim() ? { node_version: raw.node_version.trim().slice(0, 40) } : {}),
    ...(typeof raw.package_manager === 'string' && raw.package_manager.trim() ? { package_manager: raw.package_manager.trim().slice(0, 40) } : {})
  }
  const warnings = sanitizeInitWarnings(result.warnings, context)
  const base = {
    ok: true,
    workspace: publicWorkspaceWithFocus(workspace),
    config_path: relConfig,
    detected,
    yaml: result.yaml,
    ...(warnings.length ? { warnings } : {})
  }
  if (action === 'init_preview') {
    return {
      ...base,
      exists: Boolean(result.exists),
      doctor_preview: sanitizeDoctorChecks(result.doctor_preview, context)
    }
  }
  return {
    ...base,
    written: Boolean(result.written),
    doctor: sanitizeDoctorChecks(result.doctor, context)
  }
}

function checked(result, query, context) {
  if (query.action === 'artifact') return checkedArtifact(result, query)
  if (query.action === 'doctor') {
    if (result?.error) return result
    return sanitizeDoctorChecks(result, context) || failure('version')
  }
  if (result?.error) return result
  if (query.action === 'workflows' || query.action === 'save_workflow') {
    return result?.catalog?.schema_version === 1 && Array.isArray(result.entries) &&
      typeof result.revision === 'string' ? result : failure('version')
  }
  if (query.action === 'validate_workflow') {
    return result?.schema_version === 1 && Array.isArray(result.steps) && result.id === query.template.id ? result : failure('version')
  }
  if (query.action === 'observe') {
    if (result?.schema_version !== 1 || !Array.isArray(result.runs) || result.run?.run_id !== query.id) return failure('version')
    return result
  }
  if (query.action === 'restore') {
    return result?.status === 'restored' && result.run_id === query.run_id ? { status: 'restored', run_id: result.run_id } : failure('unknown')
  }
  if (query.action === 'project_tick') {
    if (result?.run_id !== query.id || !Array.isArray(result.decisions)) return failure('version')
    return result
  }
  if (query.action === 'review') {
    if (query.pull_request) return checkedPullRequestReview(result, query.pull_request)
    const expectedId = query.project ? query.project.project?.id : query.ticket?.id
    if (!result?.project || result.ticket?.id !== expectedId || !uuid.test(result.request_id) ||
        !/^[0-9a-f]{64}$/.test(result.fingerprint)) return failure('version')
    return result
  }
  if (edits.includes(query.action) || query.action === 'request_changes') {
    // Proposals, catalogs and accepted gates keep their own status; only the identity must match.
    const states = ['catalog', 'proposed', 'accepted', 'changes_requested']
    if (!states.includes(result?.status) || result.run_id !== query.id) return failure('unknown')
    if (query.action !== 'catalog_nodes' && result.request_id !== query.request_id) return failure('unknown')
    return result
  }
  if (result?.status !== 'accepted' || !uuid.test(result.run_id) || (query.id && result.run_id !== query.id) ||
      result.request_id !== query.request_id) return failure('unknown')
  return { status: 'accepted', run_id: result.run_id, request_id: result.request_id }
}

export function findWorkspaceConfig(rootPath, exists = existsSync) {
  if (!rootPath || !isAbsolute(rootPath)) return null
  for (const rel of CONFIG_CANDIDATES) {
    const candidate = join(rootPath, rel)
    if (exists(candidate)) return candidate
  }
  return null
}

// A supplied workspace ID is authoritative: an ID that names no local workspace (remote, removed or unknown)
// focuses nothing. Without an ID, only a single exact name and branch match counts.
export function focusedWorkspace(local, ctx) {
  if (!ctx || typeof ctx !== 'object') return null
  if (ctx.workspaceId) return local.find(w => w.id === ctx.workspaceId) || null
  const named = local.filter(w => w.name === ctx.displayName && w.branch === ctx.branch)
  return named.length === 1 ? named[0] : null
}

async function discoverLocalWorkspaces(orca, exists = existsSync) {
  const none = { configured: [], unconfigured: [], all: [], focused: null, listFailed: false }
  if (!orca?.host?.call) return none
  let list
  try { list = await orca.host.call('workspace.list', {}) } catch { return { ...none, listFailed: true } }
  const local = (list?.workspaces || []).filter(w =>
    w && (w.hostId === 'local' || w.hostId === null || w.hostId === undefined) &&
    typeof w.path === 'string' && isAbsolute(w.path)
  )
  if (!local.length) return none

  let ctx = null
  try { ctx = await orca.host.call('workspace.readContext', {}) } catch { ctx = null }
  const focus = focusedWorkspace(local, ctx)

  const ordered = focus ? [focus, ...local.filter(w => w !== focus)] : local
  const seenConfig = new Set()
  const seenRoot = new Set()
  const configured = []
  const unconfigured = []
  const all = []
  for (const w of ordered) {
    const configPath = findWorkspaceConfig(w.path, exists)
    const entry = { ...publicWorkspace(w), rootPath: w.path, configPath, focused: w === focus }
    if (configPath) {
      if (seenConfig.has(configPath)) continue
      seenConfig.add(configPath)
      configured.push(entry)
      all.push(entry)
    } else if (!seenRoot.has(w.path)) {
      seenRoot.add(w.path)
      unconfigured.push(entry)
      all.push(entry)
    }
  }
  const focused = focus ? { ...publicWorkspace(focus), configured: configured.some(w => w.focused) } : null
  return { configured, unconfigured, all, focused, listFailed: false }
}

// The configured local workspaces, focused first, and the focused workspace whether or not it is configured.
export async function discoverWorkspaces(orca, exists = existsSync) {
  const { configured, focused, listFailed } = await discoverLocalWorkspaces(orca, exists)
  return { workspaces: configured, focused, listFailed }
}

// Identifies the configuration a review was made against without disclosing its path.
function targetKey(configPath) {
  try {
    return createHash('sha256').update(configPath).update('\0').update(readFileSync(configPath)).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

const workspaceListError = () => ({ code: 'workspace_list', error: 'Could not read open workspaces from Orca. Try again.' })
const workspaceMissingError = () => ({ code: 'workspace', error: 'That workspace is no longer open or has no Giraffe configuration. Choose another repository.' })

// Single snapshot resolver for selection, observe, review and start.
// The target is explicit: a workspace chosen in the panel, else the configuration pinned in Settings, else the focused
// workspace when it has a configuration. There is no fallback to another workspace and no silent redirect.
async function resolveTarget(orca, state, options = {}) {
  const settings = (await orca.settings.get()) || {}
  const giraffePath = typeof settings.giraffePath === 'string' ? settings.giraffePath.trim() : ''
  const configPath = typeof settings.configPath === 'string' ? settings.configPath.trim() : ''
  const runsDir = typeof settings.runsDir === 'string' ? settings.runsDir.trim() : ''
  const rubyPath = typeof settings.rubyPath === 'string' ? settings.rubyPath.trim() : ''

  if ((giraffePath && !isAbsolute(giraffePath)) ||
      (configPath && !isAbsolute(configPath)) ||
      (runsDir && !isAbsolute(runsDir)) ||
      (rubyPath && !isAbsolute(rubyPath))) {
    return { invalid: true }
  }

  const bundled = bundledPaths()
  const effectiveGiraffePath = giraffePath || (bundled.available ? bundled.cli : '')
  const local = await discoverLocalWorkspaces(orca)
  const { configured: discovered, focused, listFailed } = local
  const pick = w => ({ id: w.id, name: w.name, branch: w.branch, ...(w.project ? { project: w.project } : {}) })
  const publicWorkspaces = discovered.map(w => ({ ...pick(w), focused: w.focused }))
  const initMeta = {
    unconfiguredWorkspaces: local.unconfigured.map(publicWorkspaceWithFocus),
    unconfiguredTarget: local.unconfigured[0] || null,
    allLocal: local.all
  }
  const pinned = Boolean(configPath)

  const selecting = Object.hasOwn(options, 'selectId')
  const wantedId = selecting ? options.selectId : state.selectedId

  if (wantedId) {
    if (listFailed) {
      return {
        error: workspaceListError(),
        paths: { giraffePath: effectiveGiraffePath, configPath, runsDir, rubyPath },
        workspaces: publicWorkspaces,
        activeWorkspace: null,
        focused,
        pinned,
        target: { kind: 'none', key: null },
        ...initMeta
      }
    }
    const selected = discovered.find(w => w.id === wantedId)
    // An unconfigured workspace can be chosen to set it up. A chosen workspace that loses its configuration is an error.
    const setup = !selected && (selecting || state.settingUp) ? local.unconfigured.find(w => w.id === wantedId) : null
    if (setup) {
      if (selecting) Object.assign(state, { selectedId: wantedId, settingUp: true })
      return {
        paths: { giraffePath: effectiveGiraffePath, configPath: '', runsDir, rubyPath },
        workspaces: publicWorkspaces,
        activeWorkspace: null,
        focused,
        pinned,
        target: { kind: 'setup', key: null },
        ...initMeta,
        unconfiguredTarget: setup
      }
    }
    if (!selected) {
      return {
        error: workspaceMissingError(),
        paths: { giraffePath: effectiveGiraffePath, configPath, runsDir, rubyPath },
        workspaces: publicWorkspaces,
        activeWorkspace: null,
        focused,
        pinned,
        target: { kind: 'none', key: null },
        ...initMeta
      }
    }
    const key = targetKey(selected.configPath)
    if (selecting && key) state.selectedId = wantedId
    if (key && state.selectedId === wantedId) state.settingUp = false
    return {
      ...(key ? {} : { error: failure('configuration') }),
      paths: { giraffePath: effectiveGiraffePath, configPath: selected.configPath, runsDir, rubyPath },
      workspaces: publicWorkspaces,
      activeWorkspace: pick(selected),
      focused,
      pinned,
      target: { kind: 'selected', key },
      rootPath: selected.rootPath,
      ...initMeta
    }
  }

  if (selecting) Object.assign(state, { selectedId: null, settingUp: false })
  const active = configPath ? null : discovered.find(w => w.focused) || null
  const effectiveConfig = active ? active.configPath : configPath
  const kind = configPath ? 'pinned' : active ? 'focused' : 'none'
  const key = effectiveConfig ? targetKey(effectiveConfig) : null
  return {
    ...(effectiveConfig && !key ? { error: failure('configuration') } : {}),
    paths: { giraffePath: effectiveGiraffePath, configPath: effectiveConfig, runsDir, rubyPath },
    workspaces: publicWorkspaces,
    activeWorkspace: active ? pick(active) : null,
    focused,
    pinned,
    target: { kind, key },
    rootPath: active?.rootPath,
    ...initMeta
  }
}

async function handleInit(orca, state, action, input, signal) {
  validate(action, input)
  const resolved = await resolveTarget(orca, state)
  if (resolved.invalid || !resolved.paths?.giraffePath) return failure('configuration')
  const requestedId = typeof input?.workspace_id === 'string' && input.workspace_id.trim() ? input.workspace_id.trim() : null
  const target = requestedId
    ? resolved.allLocal.find(w => w.id === requestedId)
    : resolved.unconfiguredTarget || resolved.allLocal[0]
  if (!target) return failure('configuration')

  const query = action === 'init_write'
    ? { action: 'init_write', dir: target.rootPath, force: Boolean(input?.force) }
    : { action: 'init_preview', dir: target.rootPath }

  const raw = await execute(resolved.paths, query, [], signal)
  const sanitized = sanitizeInitResult(action, raw, target)
  if (action !== 'init_write' || sanitized.error || !sanitized.written) return sanitized

  // Refresh workspace discovery & observe automatically so the panel transitions immediately.
  const nextResolved = await resolveTarget(orca, state, { selectId: target.id })
  const matched = !nextResolved.error && nextResolved.activeWorkspace && nextResolved.paths?.configPath ? nextResolved : null
  let observed = null
  if (matched) {
    const doctorContext = { configPath: matched.paths.configPath, rootPath: matched.rootPath || target.rootPath }
    observed = checked(await execute(matched.paths, { action: 'observe' }, [], signal), { action: 'observe' }, doctorContext)
    if (observed && typeof observed === 'object') {
      observed = { ...observed, ...targetReply(matched) }
    }
  }
  return {
    ...sanitized,
    ...targetReply(matched || nextResolved),
    observe: observed
  }
}

const targetReply = ({ workspaces, activeWorkspace, focused, pinned, target, paths, unconfiguredWorkspaces }) => ({
  workspaces, active_workspace: activeWorkspace, focused_workspace: focused, pinned, target,
  ...(paths?.giraffePath && unconfiguredWorkspaces?.length ? { unconfigured_workspaces: unconfiguredWorkspaces } : {})
})

const refuseExport = message => { throw new ExportError(message) }

function plainDirectory(path, label) {
  let stat
  try { stat = lstatSync(path) } catch { return false }
  if (!stat.isDirectory()) refuseExport(label + ' must be a regular folder, not a link or a file.')
  return true
}

// Saves a workflow beside the repository's own configuration. The panel names a saved workflow and a destination,
// never a path or any content. The engine compiles the result before it counts: a refused export leaves no change.
async function exportWorkflow({ paths, rootPath }, input, signal) {
  const { configPath } = paths
  const folder = dirname(configPath)
  const files = join(folder, 'workflows')
  const read = async config => {
    const query = { action: 'workflows' }
    return checked(await execute({ ...paths, configPath: config }, query, [], signal), query, {})
  }
  const library = await read(configPath)
  if (library.error) return library
  try {
    const inside = rootPath ? relative(rootPath, folder) : '..'
    const shown = inside.startsWith('..') || isAbsolute(inside) ? basename(folder) : inside.split('\\').join('/')
    const taken = plainDirectory(files, 'The workflows folder') ? readdirSync(files) : []
    const choices = exportChoices(library, input.id, { builtin: isBuiltin, folder: shown, config: basename(configPath), taken })
    if (!input.destination) return { id: input.id, revision: library.revision, choices: choices.map(({ policy, ...shared }) => shared) }
    if (input.revision !== library.revision) return failure('workflow_conflict')
    const choice = choices.find(item => item.kind === input.destination)
    if (choice.error) return { code: 'export', error: choice.error }
    const save = choice.kind === 'workflow' ? saveWorkflowFile : saveRepositoryWorkflow
    const saved = await save({ configPath, files, choice, id: input.id, read })
    if (saved.error) return saved
    return { written: true, path: choice.path, destination: choice.kind, library: saved, target: targetKey(configPath) }
  } catch (error) {
    if (error instanceof ExportError) return { code: 'export', error: error.message }
    // A file system error message names host paths.
    return { code: 'export', error: 'Could not write to this repository. Check its folder permissions and try again.' }
  }
}

// The engine's own words where it gives them; never a path.
const refused = library => ({ code: 'export', error: 'Not exported. ' + library.error })

async function saveWorkflowFile({ configPath, files, choice, id, read }) {
  const path = join(files, basename(choice.path))
  const created = !existsSync(files)
  let kept = false
  if (created) mkdirSync(files)
  try {
    writeFileSync(path, choice.yaml, { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') refuseExport('That workflow file was just created by someone else. Export again to choose another name.')
    rmSync(path, { force: true })
    throw error
  }
  try {
    const library = await read(configPath)
    if (library.error) return refused(library)
    kept = library.entries.some(item => item.template.id === id && item.read_only)
    return kept ? library : { code: 'export', error: 'Giraffe did not pick up the exported file, so it was removed.' }
  } finally {
    if (!kept) {
      rmSync(path, { force: true })
      if (created && !readdirSync(files).length) rmdirSync(files)
    }
  }
}

async function saveRepositoryWorkflow({ configPath, choice, read }) {
  const stat = lstatSync(configPath)
  if (!stat.isFile()) refuseExport('The repository configuration must be a regular file, not a link.')
  const before = readFileSync(configPath, 'utf8')
  // Try it beside the real configuration, where relative paths and `extends:` resolve the same way.
  const candidate = join(dirname(configPath), '.export-' + randomUUID() + extname(configPath))
  try {
    writeFileSync(candidate, upsertWorkflowYaml(before, choice.yaml), { flag: 'wx', mode: stat.mode & 0o777 })
    const library = await read(candidate)
    if (library.error) return refused(library)
    const root = library.entries.find(item => item.template.id === 'default')?.template || {}
    const same = POLICY_KEYS.every(key => isDeepStrictEqual(root[key] ?? [], choice.policy[key] ?? []))
    if (!same) refuseExport('This configuration combines its workflow with a shared one or is not plain block YAML, so the result would differ. Export a workflow file instead.')
    if (readFileSync(configPath, 'utf8') !== before) refuseExport('The repository configuration changed while exporting. Try again.')
    renameSync(candidate, configPath)
    return library
  } finally {
    rmSync(candidate, { force: true })
  }
}

async function handle(orca, state, action, input, signal, lookup, projectLookup) {
  if (initActions.includes(action)) return handleInit(orca, state, action, input, signal)
  const { args, kind, reference, key, pr, mismatch } = validate(action, input)
  if (mismatch) return { code: 'workflow', error: mismatch }
  const resolved = await resolveTarget(orca, state)
  if (resolved.invalid) return failure('configuration')
  if (resolved.error) return action === 'observe' ? { ...resolved.error, ...targetReply(resolved) } : resolved.error
  const { paths, rootPath, target, unconfiguredTarget, unconfiguredWorkspaces } = resolved
  const { giraffePath, configPath, runsDir } = paths
  if (!giraffePath || target.kind === 'setup' || !(configPath || runsDir)) {
    if (action !== 'observe') return failure('configuration')
    const hasTarget = resolved.workspaces.length || resolved.focused || resolved.pinned
    const hasInit = Boolean(giraffePath && unconfiguredTarget)
    if (!hasTarget && !hasInit) return { setup: true }
    return {
      setup: true,
      ...(hasTarget ? targetReply(resolved) : {}),
      ...(hasInit ? {
        unconfigured_workspace: publicWorkspaceWithFocus(unconfiguredTarget),
        unconfigured_workspaces: unconfiguredWorkspaces
      } : {})
    }
  }
  if ((!inspections.includes(action) || action === 'doctor') && action !== 'restore' && !configPath) return failure('configuration')
  if (input.target !== undefined && input.target !== target.key) return failure('changed')

  if (action === 'export_workflow') return exportWorkflow(resolved, input, signal)

  const query = { action, ...input }
  delete query.target
  if (pr) {
    delete query.issue
    query.pull_request = pr
  } else if (reference) {
    delete query.issue
    if (kind === 'project') {
      try { query.project = await projectLookup(reference, action === 'review' ? signal : undefined) }
      catch { return failure('linear') }
      if (!query.project?.project?.id || !query.project?.project?.name) return failure('ticket')
    } else {
      // A changed ticket is rejected when the controller checks the review fingerprint.
      try { query.ticket = await lookup(reference, action === 'review' ? signal : undefined) }
      catch { return failure('linear') }
      if (query.ticket?.id !== key) return failure('ticket')
    }
  }
  const doctorContext = { configPath, rootPath: rootPath || '' }
  const reply = checked(await execute(paths, query, args, signal), query, doctorContext)
  if (action === 'observe' && reply?.error && configPath && ['configuration', 'read', 'workflow', 'executable'].includes(reply.code)) {
    // Opportunistically attach structured `control` "doctor" checks; older external binaries gracefully fall back.
    try {
      const rawDoctor = await execute(paths, { action: 'doctor' }, [], signal)
      const doc = !rawDoctor?.error ? sanitizeDoctorChecks(rawDoctor, doctorContext) : null
      if (doc?.checks?.length) reply.checks = doc.checks
    } catch { /* graceful fallback to local checklist */ }
  }
  if (action === 'observe' && reply && typeof reply === 'object') return { ...reply, ...targetReply(resolved) }
  if (action === 'review' && reply && !reply.error) return { ...reply, target: target.key }
  return reply
}

export function register(orca, lookup, projectLookup = projectFromOrca) {
  const state = { selectedId: null, settingUp: false }
  const subscriptions = []
  if (orca.settings?.onDidChange) {
    subscriptions.push(orca.settings.onDidChange(() => { Object.assign(state, { selectedId: null, settingUp: false }) }))
  }
  // An explicit choice only: null returns to the pinned configuration or the focused workspace.
  orca.panels.handle('runs.select_workspace', async input => {
    only(input || {}, ['workspace_id'])
    const id = input?.workspace_id
    if (id !== null && id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 256)) {
      throw new Error('Invalid workspace ID')
    }
    const wanted = id ? id.trim() : null
    const resolved = await resolveTarget(orca, state, { selectId: wanted })
    if (resolved.invalid) return failure('configuration')
    if (resolved.error) return { ...resolved.error, ...targetReply(resolved) }
    return targetReply(resolved)
  })
  for (const action of methods) {
    orca.panels.handle('runs.' + action, (input, { signal }) => handle(orca, state, action, input, signal, lookup, projectLookup))
  }
  return () => { for (const sub of subscriptions) sub?.dispose?.() }
}

let dispose = null

export default function activate(orca) {
  dispose = register(orca, issueFromOrca, projectFromOrca)
}

export function deactivate() {
  dispose?.()
  dispose = null
}
