import { button, cleanErrorText, el, icon } from './view.mjs'

const STACK_LABELS = {
  ruby: 'Ruby',
  rails: 'Ruby on Rails',
  node: 'Node',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  python: 'Python',
  go: 'Go',
  rust: 'Rust',
  elixir: 'Elixir',
  orca_plugin: 'Orca plugin',
  unknown: 'Repository'
}

export function formatStack(stack) {
  const key = String(stack || '').trim().toLowerCase()
  if (!key) return 'Repository'
  if (STACK_LABELS[key]) return STACK_LABELS[key]
  const words = key.replace(/[_-]+/g, ' ').trim()
  if (!words) return 'Repository'
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function formatCommand(argv) {
  if (!Array.isArray(argv) || !argv.length) return ''
  return argv.map(part => {
    const text = String(part)
    if (!text) return '""'
    return /[\s"'`$\\]/.test(text) ? JSON.stringify(text) : text
  }).join(' ')
}

export function fallbackSetupCard(state) {
  return el('section', 'setup-card',
    el('strong', 'setup-title', state.setup ? 'Connect a workspace' : 'Zero-config setup'),
    el('p', 'setup-copy', 'Drop ', el('code', '', '.giraffe/config.yml'), ' or ', el('code', '', 'config/orca.json'),
      ' into any local Orca workspace to connect automatically — no plugin settings required.'),
    el('p', 'muted setup-alt', 'Or set optional path overrides in Settings → Plugins → Giraffe.'),
    button('primary', 'switch', '', 'Preview zero-config demo', icon('arrow')))
}

function repoHeader(state, workspace, detected) {
  const candidates = Array.isArray(state.unconfiguredWorkspaces) ? state.unconfiguredWorkspaces : []
  if (candidates.length > 1) {
    const picker = el('select', 'init-workspace-select')
    picker.id = 'init-workspace'
    picker.setAttribute('aria-label', 'Workspace to initialize')
    for (const item of candidates) {
      const opt = document.createElement('option')
      opt.value = item.id
      opt.textContent = item.branch ? `${item.name} (${item.branch})` : item.name
      if (item.id === workspace.id) opt.selected = true
      picker.append(opt)
    }
    return el('div', 'init-repo-row', icon('repo'), picker)
  }
  const repoMeta = el('div', 'init-repo-meta',
    el('strong', 'init-repo-name', workspace.name || 'Workspace'),
    workspace.branch ? el('code', 'init-branch', workspace.branch) : null,
    detected?.github_repo ? el('span', 'muted init-github', detected.github_repo) : null)
  return el('div', 'init-repo-row', icon('repo'), repoMeta)
}

function factRow(key, valueNode) {
  return el('div', 'init-fact', el('span', 'init-fact-label muted', key), el('div', 'init-fact-value', valueNode))
}

function commandListNode(commands, emptyText) {
  const list = Array.isArray(commands) ? commands.filter(cmd => Array.isArray(cmd) && cmd.length) : []
  if (!list.length) return el('span', 'muted', emptyText)
  return el('div', 'init-cmd-list', ...list.map(cmd => el('code', 'init-cmd', formatCommand(cmd))))
}

function doctorSummaryNode(doctor) {
  if (!doctor || !Array.isArray(doctor.checks) || !doctor.checks.length) return null
  const issues = doctor.checks.filter(c => c && c.status !== 'pass')
  if (!issues.length) {
    return el('div', 'init-doctor-ok',
      icon('check'),
      el('span', '', `Doctor ready · ${doctor.checks.length} checks passed`))
  }
  const list = el('ul', 'doctor-checks init-doctor-list')
  for (const check of issues.slice(0, 4)) {
    const warn = check.status === 'warn'
    list.append(el('li', 'doctor-check ' + (warn ? 'warn' : 'fail'),
      icon(warn ? 'alert' : 'close'),
      el('div', 'doctor-check-body',
        el('strong', '', check.summary || check.id),
        check.fix ? el('p', 'muted doctor-hint', check.fix) : null)))
  }
  return list
}

const HOME_PATH_RE = /(?:[A-Za-z]:)?(?:\/(?:Users|home)\/[^\s/'"`)\]]+(?:\/[^\s'"`)\]]*)?|~\/[^\s'"`)\]]*)/g

function scrubHomePaths(text) {
  return text.replace(HOME_PATH_RE, '<local path>')
}

function warningText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  return scrubHomePaths(cleanErrorText(raw)).trim()
}

function normalizeEntry(entry) {
  if (typeof entry === 'string') {
    const text = warningText(entry)
    return text ? { text } : null
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const fields = [warningText(entry.summary) || warningText(entry.message), warningText(entry.detail), warningText(entry.fix)]
  const parts = fields.filter(Boolean)
  if (!parts.length) return null
  const lead = parts[0]
  const out = { summary: lead }
  if (fields[1] && fields[0] && fields[1] !== lead) out.detail = fields[1]
  if (fields[2] && fields[2] !== lead) out.fix = fields[2]
  return out
}

function usableList(list) {
  return Array.isArray(list) && list.some(item => normalizeEntry(item))
}

export function normalizeWarnings(preview, state) {
  const source = usableList(preview?.warnings) ? preview.warnings
    : (usableList(state?.initWarnings) ? state.initWarnings : [])
  const seen = new Set()
  const out = []
  for (const item of source) {
    const entry = normalizeEntry(item)
    if (!entry) continue
    const key = entry.text ?? entry.summary
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

export function warningsNode(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return null
  const list = el('ul', 'doctor-checks init-warnings')
  for (const w of warnings) {
    if (!w) continue
    const body = typeof w.text === 'string'
      ? el('div', 'doctor-check-body', el('strong', '', w.text))
      : el('div', 'doctor-check-body',
        el('strong', '', w.summary),
        w.detail ? el('p', 'muted doctor-hint', w.detail) : null,
        w.fix ? el('p', 'muted doctor-hint', w.fix) : null)
    list.append(el('li', 'doctor-check warn', icon('alert'), body))
  }
  return list.children.length ? list : null
}

function monorepoScopeNode(detected) {
  const subdir = detected?.repo_subdir
  if (!subdir) return null
  return el('div', 'init-scope',
    el('div', 'init-scope-head',
      el('span', 'init-scope-badge', 'Monorepo'),
      el('span', 'muted init-scope-note', 'Scoped package detected')),
    el('div', 'init-scope-grid',
      detected.monorepo_root ? el('span', 'init-fact-label muted', 'Git root') : null,
      detected.monorepo_root ? el('code', 'init-chip init-root-chip', detected.monorepo_root) : null,
      el('span', 'init-fact-label muted', 'Package subdir'),
      el('code', 'init-chip init-subdir', subdir)))
}

export function initCard(state) {
  const workspace = state.unconfiguredWorkspace
  if (!workspace || state.initUnsupported) return fallbackSetupCard(state)

  const preview = state.initPreview
  const detected = preview?.detected || null
  const stackName = detected ? formatStack(detected.stack) : null
  const header = el('div', 'between init-card-head',
    el('strong', 'setup-title', 'Initialize Giraffe in this repo'),
    stackName ? el('span', 'init-stack-badge', stackName) : null)

  const card = el('section', 'setup-card init-card', header, repoHeader(state, workspace, detected))

  if (state.initLoading && !preview) {
    card.append(
      el('p', 'setup-copy muted', 'Inspecting repository stack, branch, and test commands…'),
      el('div', 'init-actions',
        button('secondary', 'switch', '', 'Preview zero-config demo', icon('arrow'))))
    return card
  }

  if (!preview) {
    if (state.initError) {
      const box = el('div', 'notice failed init-error',
        el('p', 'reason', cleanErrorText(state.initError)))
      box.setAttribute('role', 'alert')
      card.append(box)
    }
    card.append(
      el('p', 'setup-copy', 'Create ', el('code', '', '.giraffe/config.yml'), ' to connect this repository automatically.'),
      el('div', 'init-actions',
        button('primary', 'init-preview-retry', workspace.id, icon('refresh'), 'Retry detection'),
        button('secondary', 'switch', '', 'Preview zero-config demo', icon('arrow'))))
    return card
  }

  const scopeNode = monorepoScopeNode(detected)
  if (scopeNode) card.append(scopeNode)

  const facts = el('div', 'init-facts',
    factRow('Base', el('code', 'init-chip', detected.base || 'main')),
    factRow('Runner', el('span', 'init-runner-val',
      el('code', 'init-chip', detected.runner || 'claude'),
      detected.available_runners?.includes(detected.runner)
        ? el('span', 'init-runner-ok', 'ready')
        : null)),
    factRow('Checks', commandListNode(detected.checks, 'None detected')),
    detected.spec_command?.length ? factRow('Spec', el('code', 'init-cmd', formatCommand(detected.spec_command))) : null,
    detected.lint?.length ? factRow('Lint', commandListNode(detected.lint, '')) : null)

  card.append(facts)

  const doctorNode = doctorSummaryNode(preview.doctor_preview)
  if (doctorNode) card.append(doctorNode)

  const warnNode = warningsNode(normalizeWarnings(preview, state))
  if (warnNode) card.append(warnNode)

  const yamlPreview = el('details', 'init-yaml',
    el('summary', 'init-yaml-summary',
      icon('file'),
      el('code', '', preview.config_path || '.giraffe/config.yml'),
      el('span', 'muted init-yaml-hint', 'Preview'),
      icon('down')),
    el('pre', 'init-code', el('code', '', preview.yaml)))
  if (state.initYamlOpen) yamlPreview.open = true
  card.append(yamlPreview)

  if (state.initError) {
    const box = el('div', 'notice failed init-error',
      el('p', 'reason', cleanErrorText(state.initError)))
    box.setAttribute('role', 'alert')
    card.append(box)
  }

  const writeBtn = button('primary init-primary', 'init-write', workspace.id,
    icon('plus'), state.initBusy ? 'Initializing…' : 'Initialize .giraffe/config.yml')
  if (state.initBusy) writeBtn.disabled = true

  const copyBtn = button('secondary init-copy', 'init-copy-yaml', '', icon('copy'), 'Copy YAML')
  if (state.initBusy) copyBtn.disabled = true

  const demoBtn = button('secondary init-demo', 'switch', '', 'Preview zero-config demo', icon('arrow'))
  if (state.initBusy) demoBtn.disabled = true

  card.append(
    el('div', 'init-actions',
      writeBtn,
      el('div', 'init-secondary-actions', copyBtn, demoBtn)),
    el('p', 'muted setup-alt', 'Or set optional path overrides in Settings → Plugins → Giraffe.'))
  return card
}
