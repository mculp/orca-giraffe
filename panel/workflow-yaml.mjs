// Canonical `workflow:` YAML for a Workflow Studio template. Pure functions: the panel, the worker and
// scripts/export-studio-yaml.mjs all render through here, so a preview is exactly what gets written.
export const POLICY_KEYS = ['name', 'finish', 'settings', 'nodes', 'edges', 'removed', 'loops', 'skips']
const OPTIONAL_LISTS = ['edges', 'removed', 'loops', 'skips']
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

export class ExportError extends Error {}

export function sanitizeText(text) {
  return String(text ?? '')
    .replace(/\/(?:Users|home|private|tmp|var|opt|Volumes)\/[^\s),;"']+/g, '<path>')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export const fail = message => { throw new ExportError(message) }
export const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// Instruction prompts may span lines (the engine accepts them); JSON-quoted on export.
const PROMPT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/

function checkValue(value, where, prompt = false) {
  if (typeof value === 'string') {
    if ((prompt ? PROMPT_CONTROL : CONTROL).test(value)) fail(`${where} contains a control character; remove it in Workflow Studio and save again`)
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`${where} is not a finite number`)
  } else if (value === null || typeof value === 'boolean') {
    // ok
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => checkValue(v, `${where}[${i}]`, prompt))
  } else if (isPlain(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (CONTROL.test(k)) fail(`${where} has a key with a control character; rename it and save again`)
      checkValue(v, `${where}.${k}`, k === 'prompt')
    }
  } else {
    fail(`${where} has an unsupported value type`)
  }
}

export function extractCanonicalPolicy(form) {
  if (!isPlain(form)) fail('Saved workflow must be an object; re-save it in Workflow Studio')
  for (const key of ['name', 'finish']) {
    if (typeof form[key] !== 'string' || form[key].trim() === '') {
      fail(`Saved workflow is missing a non-empty string "${key}"; set it in Workflow Studio and save again`)
    }
  }
  const settings = form.settings === undefined ? {} : form.settings
  if (!isPlain(settings)) fail('"settings" must be an object; fix it in Workflow Studio and save again')
  const nodes = form.nodes === undefined ? [] : form.nodes
  if (!Array.isArray(nodes)) fail('"nodes" must be a list; fix it in Workflow Studio and save again')
  nodes.forEach((n, i) => { if (!isPlain(n)) fail(`nodes[${i}] must be an object; fix it and save again`) })
  const policy = { name: form.name, finish: form.finish, settings, nodes }
  for (const key of OPTIONAL_LISTS) {
    const v = form[key]
    if (v === undefined || v === null) continue
    if (!Array.isArray(v)) fail(`"${key}" must be a list; fix it in Workflow Studio and save again`)
    if (v.length) policy[key] = v
  }
  checkValue(policy, 'workflow')
  return policy
}

const RESERVED = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i
function scalar(value) {
  if (typeof value === 'string') {
    return /^[A-Za-z_][A-Za-z0-9_./ -]*$/.test(value) && !/\s$/.test(value) && !RESERVED.test(value)
      ? value
      : JSON.stringify(value)
  }
  return JSON.stringify(value)
}

function inline(value) {
  if (Array.isArray(value)) return value.length ? JSON.stringify(value) : '[]'
  if (isPlain(value)) return Object.keys(value).length ? JSON.stringify(value) : '{}'
  return scalar(value)
}

function entryLines(obj, indent) {
  const pad = ' '.repeat(indent)
  const out = []
  for (const [key, value] of Object.entries(obj)) {
    const k = scalar(key)
    if (Array.isArray(value) && value.length) {
      out.push(`${pad}${k}:`)
      for (const item of value) {
        if (isPlain(item) && Object.keys(item).length) {
          const sub = entryLines(item, indent + 2)
          sub[0] = `${pad}- ${sub[0].slice(indent + 2)}`
          out.push(...sub)
        } else {
          out.push(`${pad}- ${inline(item)}`)
        }
      }
    } else if (isPlain(value) && Object.keys(value).length) {
      out.push(`${pad}${k}:`, ...entryLines(value, indent + 2))
    } else {
      out.push(`${pad}${k}: ${inline(value)}`)
    }
  }
  return out
}

export function renderWorkflowYaml(policy) {
  const ordered = {}
  for (const key of POLICY_KEYS) if (policy[key] !== undefined) ordered[key] = policy[key]
  return ['workflow:', ...entryLines(ordered, 2)].join('\n') + '\n'
}

export function upsertWorkflowYaml(existingText, workflowYaml) {
  const text = String(existingText ?? '')
  const block = workflowYaml.endsWith('\n') ? workflowYaml : `${workflowYaml}\n`
  const lines = text.split('\n')
  const start = lines.findIndex(l => /^workflow:(\s|$)/.test(l))
  if (start === -1) {
    const trimmed = text.replace(/\s+$/, '')
    return trimmed ? `${trimmed}\n\n${block}` : block
  }
  let end = lines.findIndex((l, i) => i > start && /^[^\s#-]/.test(l))
  if (end === -1) end = lines.length
  while (end > start + 1 && (lines[end - 1].trim() === '' || lines[end - 1].startsWith('#'))) end--
  const head = lines.slice(0, start).join('\n')
  const tail = lines.slice(end).join('\n')
  const keepTail = end < lines.length
  return (start ? `${head}\n` : '') + block + (keepTail ? tail : '')
}

const FILE_KEYS = ['id', 'name', 'scope', 'parent', 'finish', 'project_mode', 'settings', 'nodes', ...OPTIONAL_LISTS]
const HOST_PATH = /(?:^|[^A-Za-z0-9_.~-])(?:\/(?:Users|home)\/[^\s/]+|~)\/|[A-Za-z]:\\Users\\/

function refuseHostPaths(value, where = 'workflow') {
  if (typeof value === 'string') {
    if (HOST_PATH.test(value)) fail('Remove the local file path from ' + where + ' before exporting. Exported workflows are shared with the repository.')
  } else if (Array.isArray(value)) value.forEach((item, at) => refuseHostPaths(item, where + '[' + at + ']'))
  else if (isPlain(value)) for (const [key, item] of Object.entries(value)) refuseHostPaths(item, where + '.' + key)
}

// A workflow file that `.giraffe/workflows/` loads. It keeps the workflow's ID, so workflows that build on it still
// resolve, and the file replaces the saved copy instead of listing it twice.
export function renderWorkflowFile(template) {
  const policy = extractCanonicalPolicy(template)
  const form = { id: template.id, ...policy, scope: template.parent === 'default' ? 'repository' : template.scope,
    parent: template.parent, ...(template.project_mode ? { project_mode: template.project_mode } : {}) }
  refuseHostPaths(form)
  return entryLines(Object.fromEntries(FILE_KEYS.filter(key => form[key] !== undefined).map(key => [key, form[key]])), 0).join('\n') + '\n'
}

export function workflowFileName(template, taken = []) {
  const slug = String(template.name).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'workflow'
  const used = new Set(taken.map(name => name.toLowerCase().replace(/\.(?:ya?ml|json)$/, '')))
  const tag = String(template.id).replace(/[^a-z0-9]/g, '').slice(0, 8)
  return [slug, slug + '-' + tag, String(template.id)].find(name => !used.has(name)) + '.yml'
}

// The saved copy still builds on the repository workflow after an export, so its nodes need IDs of their own there.
const repositoryNode = id => ('w-repo-' + id.replace(/^w-(?:repo-)?/, '')).slice(0, 50)

// The complete repository workflow: what the workflow runs today, including everything it inherits. Exporting the same
// workflow again gives the same result instead of adding its nodes and instructions a second time.
export function repositoryPolicy({ template, plan }, root, catalog) {
  const held = new Set((root.nodes || []).map(node => node.id))
  const added = plan.nodes.filter(node => !held.has(node.id))
  const ids = new Map(added.map(node => [node.id, repositoryNode(node.id)]))
  const rename = id => ids.get(id) || id
  const input = binding => binding?.from ? { from: { ...binding.from, node: rename(binding.from.node) } } : binding
  const moved = added.map(node => ({
    ...node, id: rename(node.id), after: (node.after || []).map(rename),
    ...(node.inputs ? { inputs: Object.fromEntries(Object.entries(node.inputs).map(([key, value]) => [key, input(value)])) } : {})
  }))
  const fresh = new Map(moved.map(node => [node.id, node]))
  const settings = structuredClone(plan.settings || {})
  for (const [stage, options] of Object.entries(settings)) {
    const before = root.settings?.[stage]?.prompt
    const own = before && options.prompt?.startsWith(before + '\n') ? options.prompt.slice(before.length + 1) : null
    if (own && ('\n' + before + '\n').includes('\n' + own + '\n')) options.prompt = before
  }
  const distinct = (list, key) => [...new Map((list || []).map(item => [key(item), item])).values()]
  const engineSkip = skip => (catalog.default_skips || []).some(item => item.node === skip.node && item.reason === skip.reason)
  return extractCanonicalPolicy({
    name: template.name, finish: plan.finish, settings,
    nodes: [...plan.nodes.filter(node => held.has(node.id) && !fresh.has(node.id)), ...moved],
    edges: distinct((plan.edges || []).map(edge => ({ ...edge, from: rename(edge.from), to: rename(edge.to) })), JSON.stringify),
    removed: [...new Set(plan.removed || [])],
    loops: distinct((plan.loops || []).map(loop => ({ ...loop, trigger: rename(loop.trigger) })), loop => loop.trigger),
    skips: (plan.skips || []).filter(skip => !engineSkip(skip))
  })
}

const attempt = build => {
  try { return build() } catch (error) {
    if (!(error instanceof ExportError)) throw error
    return { error: error.message }
  }
}

// Both ways to share a saved workflow, each with its exact YAML or the reason it is not available.
export function exportChoices(library, id, { builtin, folder = '.giraffe', config = 'config.yml', taken = [] }) {
  const row = library.entries.find(item => item.template.id === id)
  if (!row) fail('That workflow is no longer in the library. Reload Workflow Studio.')
  if (builtin(row.template)) fail('Copy a built-in workflow to export it.')
  if (row.read_only) fail('This workflow already lives in a workflow file.')
  const { template } = row
  const root = library.entries.find(item => item.template.id === 'default').template
  const parent = library.entries.find(item => item.template.id === template.parent)
  const at = name => [folder, name].filter(Boolean).join('/')
  return [
    { kind: 'workflow', path: at('workflows/' + workflowFileName(template, taken)), ...attempt(() => {
      if (!parent || !(template.parent === 'default' || builtin(parent.template) || parent.read_only)) {
        fail('This workflow builds on ' + (parent?.template.name || 'another workflow') + ', which is only saved on this machine. Export that one first.')
      }
      return { yaml: renderWorkflowFile(template) }
    }) },
    { kind: 'config', path: at(config), ...attempt(() => {
      if (!/\.ya?ml$/i.test(config)) fail('This repository uses a JSON configuration. Export a workflow file instead.')
      if (template.project_mode || row.plan.project_mode) fail('Project workflows cannot be the repository workflow. Export a workflow file instead.')
      const policy = repositoryPolicy(row, root, library.catalog)
      refuseHostPaths(policy)
      return { yaml: renderWorkflowYaml(policy), policy }
    }) }
  ]
}
