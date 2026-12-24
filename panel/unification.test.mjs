import test from 'node:test'
import assert from 'node:assert/strict'
import { delimiter, join } from 'node:path'
import { bundledPaths, controllerEnvironment, controllerOptions, discoverRuby } from '../bridge.mjs'
import { CONFIG_CANDIDATES, findWorkspaceConfig, sanitizeDoctorChecks } from '../worker.mjs'
import { pullRequest } from './pull-request.mjs'
import { cleanBlockedReasons, sanitizeWaitReason, stateOf, stopInfo } from './model.mjs'
import { samplePrReview, samplePrRun, sampleRun, samples } from './sample.mjs'
import { adoptPrId, choices, entry, layout, sampleLibrary } from './studio-model.mjs'
import { formView, intent, launchExplanation, newRun, workflowChangesSummary } from './forms.mjs'
import { browser, cleanErrorText, errorCard, inspect } from './view.mjs'

test('self-bundled RUBYLIB isolates controller from Bundler and gem env vars', () => {
  const bundled = bundledPaths()
  assert.equal(bundled.available, true)
  assert.ok(bundled.cli.endsWith(join('vendor', 'giraffe-rb', 'bin', 'giraffe')))
  assert.equal(bundled.libDirs.length, 5)

  const source = {
    HOME: '/tmp/home',
    PATH: '/Users/dev/.local/share/mise/shims:/usr/bin:/bin',
    BUNDLE_GEMFILE: '/repo/Gemfile',
    RUBYOPT: '-rbundler/setup',
    GEM_HOME: '/repo/.gems',
    GEM_PATH: '/repo/.gems',
    BUNDLE_PATH: '/repo/vendor/bundle',
    GH_TOKEN: 'gh-tok',
    ANTHROPIC_API_KEY: 'ant-key'
  }
  const env = controllerEnvironment('/Users/dev/.local/share/mise/installs/ruby/3.4.2/bin/ruby', { action: 'observe' }, source, { bundled: true, libDirs: bundled.libDirs })
  assert.equal(env.RUBYLIB, bundled.libDirs.join(delimiter))
  for (const stripped of ['BUNDLE_GEMFILE', 'RUBYOPT', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_PATH', 'GH_TOKEN', 'ANTHROPIC_API_KEY']) {
    assert.equal(env[stripped], undefined, `${stripped} must be unset for bundled isolation`)
  }
})

test('PATH appends dirname(ruby) rather than prepending it so repo shims are never shadowed', () => {
  const source = {
    HOME: '/tmp/home',
    PATH: '/Users/dev/.local/share/mise/shims:/Users/dev/.rbenv/shims:/usr/bin:/bin'
  }
  const ruby = '/Users/dev/.local/share/mise/installs/ruby/3.4.2/bin/ruby'
  const rubyDir = '/Users/dev/.local/share/mise/installs/ruby/3.4.2/bin'
  const env = controllerEnvironment(ruby, { action: 'observe' }, source, { bundled: true })
  const parts = env.PATH.split(delimiter)
  assert.equal(parts[0], '/Users/dev/.local/share/mise/shims')
  assert.equal(parts[1], '/Users/dev/.rbenv/shims')
  assert.equal(parts.at(-1), rubyDir)
})

test('discoverRuby skips macOS /usr/bin/ruby, requires >= 3.3.0, and prefers 3.4.x over 4.0 and 3.3', async () => {
  const versions = new Map([
    ['/usr/bin/ruby', { major: 2, minor: 6, patch: 10 }],
    ['/opt/ruby-3.2/bin/ruby', { major: 3, minor: 2, patch: 6 }],
    ['/opt/ruby-3.3.6/bin/ruby', { major: 3, minor: 3, patch: 6 }],
    ['/opt/ruby-3.4.1/bin/ruby', { major: 3, minor: 4, patch: 1 }],
    ['/opt/ruby-3.4.2/bin/ruby', { major: 3, minor: 4, patch: 2 }],
    ['/opt/ruby-4.0.0/bin/ruby', { major: 4, minor: 0, patch: 0 }]
  ])
  const probed = []
  const fakeProbe = async candidate => {
    probed.push(candidate)
    const v = versions.get(candidate)
    if (!v || !(v.major > 3 || (v.major === 3 && v.minor >= 3))) return null
    return { path: candidate, version: v }
  }

  const picked34 = await discoverRuby({
    platform: 'darwin',
    candidates: [...versions.keys()],
    probe: fakeProbe
  })
  assert.equal(picked34, '/opt/ruby-3.4.2/bin/ruby')
  assert.ok(!probed.includes('/usr/bin/ruby'), 'macOS system ruby must be skipped without probing')

  const pickedHighest = await discoverRuby({
    platform: 'darwin',
    candidates: ['/opt/ruby-3.2/bin/ruby', '/opt/ruby-3.3.6/bin/ruby', '/opt/ruby-4.0.0/bin/ruby'],
    probe: fakeProbe
  })
  assert.equal(pickedHighest, '/opt/ruby-4.0.0/bin/ruby')

  const picked33 = await discoverRuby({
    platform: 'darwin',
    candidates: ['/opt/ruby-3.2/bin/ruby', '/opt/ruby-3.3.6/bin/ruby'],
    probe: fakeProbe
  })
  assert.equal(picked33, '/opt/ruby-3.3.6/bin/ruby')

  const none = await discoverRuby({
    platform: 'darwin',
    candidates: ['/usr/bin/ruby', '/opt/ruby-3.2/bin/ruby'],
    probe: fakeProbe
  })
  assert.equal(none, null)
})

test('pullRequest parser and Adopt PR preview produce pinned PR reviews and runs', () => {
  assert.deepEqual(pullRequest('#42'), { number: 42 })
  assert.deepEqual(pullRequest('example/storefront#42'), { number: 42, repository: 'example/storefront' })
  assert.deepEqual(pullRequest('https://github.com/example/storefront/pull/42/files?w=1'), { number: 42, repository: 'example/storefront' })
  assert.equal(pullRequest('GIR-42'), null)
  assert.equal(pullRequest('PR-42'), null)

  const library = sampleLibrary()
  const adopt = entry(library, adoptPrId).plan
  const review = samplePrReview({ number: 42, repository: 'example/storefront' }, { github_repo: 'example/storefront', pr_base: 'main' }, adopt)
  assert.equal(review.ticket.id, 'PR-42')
  assert.equal(review.pull_request.number, 42)
  const run = samplePrRun(review)
  assert.equal(run.status, 'planned')
  assert.equal(run.ticket.pull_request.head_sha, review.pull_request.head_sha)
})

test('gh credentials and 30s timeout apply to pull request reviews only', () => {
  const signal = new AbortController().signal
  const prQuery = { action: 'review', pull_request: { number: 42 } }
  assert.deepEqual(controllerOptions('review', signal, prQuery), { signal, timeout: 30000 })
  assert.deepEqual(controllerOptions('review', signal, { action: 'review', ticket: { id: 'GIR-1' } }), { signal, timeout: 12000 })
  const prEnv = controllerEnvironment(null, prQuery, { GH_TOKEN: 'gh-tok', ANTHROPIC_API_KEY: 'ant-key', PATH: '/usr/bin' }, { bundled: true })
  assert.equal(prEnv.GH_TOKEN, 'gh-tok')
  assert.equal(prEnv.ANTHROPIC_API_KEY, undefined)
})

test('runtime REPRODUCE not_applicable state resolves as skipped with reason', () => {
  const reason = 'Ticket triage identifies a feature, not a reported defect.'
  const node = { id: 'REPRODUCE', status: 'completed', run_state: 'skipped', reason, skip: { rule: 'not_applicable', reason } }
  const resolved = stateOf(node, samples[1])
  assert.equal(resolved.state, 'skipped')
  assert.equal(resolved.reason, reason)
})

function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const makeNode = tag => ({
    tag: tag.toLowerCase(),
    className: '',
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    get childNodes() { return this.children },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue
        this.children.push(typeof item === 'object' ? item : { text: String(item) })
      }
    },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    querySelector(sel) {
      return walk(this).find(n => (sel === 'meter' && n.tag === 'meter') || (sel === '#entry' && n.id === 'entry')) || null
    }
  })
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  const walk = (n, acc = []) => {
    if (!n || n.text !== undefined) return acc
    acc.push(n)
    for (const c of n.children || []) walk(c, acc)
    return acc
  }
  globalThis.document = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag)
  }
  try { return fn({ textOf, walk }) } finally { globalThis.document = prevDoc }
}

test('removed stages render as Removed (never Blocked) and downstream stages never display Blocked by a removed or skipped stage', () => {
  const run = {
    ...samples[0],
    steps: ['TRIAGE', 'WORKTREE', 'INVESTIGATE', 'PLAN', 'BUILD', 'VERIFY', 'PUBLISH'],
    workflow: {
      id: 'fast', name: 'Fast flow', version: 2, finish: 'PUBLISH',
      removed: ['REPRODUCE'],
      skips: [{ node: 'INVESTIGATE', reason: 'Already investigated' }]
    },
    nodes: [
      { id: 'TRIAGE', status: 'completed', run_state: 'completed', dependencies: [], attempts: [], blocked_reasons: [], artifacts: [] },
      { id: 'WORKTREE', status: 'active', run_state: 'running', dependencies: ['TRIAGE'], attempts: [], blocked_reasons: [], artifacts: [] },
      { id: 'INVESTIGATE', status: 'skipped', run_state: 'skipped', reason: 'Already investigated', skip: { rule: 'workflow', reason: 'Already investigated' }, dependencies: ['TRIAGE'], attempts: [], blocked_reasons: [], artifacts: [] },
      // Even a stale snapshot with status: 'blocked' and run_state: 'pending' must render as Removed, never Blocked.
      { id: 'REPRODUCE', status: 'blocked', run_state: 'pending', reason: 'Waiting for INVESTIGATE, WORKTREE', dependencies: ['INVESTIGATE', 'WORKTREE'], attempts: [], blocked_reasons: ['Blocked by INVESTIGATE'], artifacts: [] },
      // Downstream PLAN referencing removed REPRODUCE and skipped INVESTIGATE must strip both.
      { id: 'PLAN', status: 'blocked', run_state: 'pending', reason: 'Blocked by INVESTIGATE, REPRODUCE', dependencies: ['WORKTREE', 'INVESTIGATE', 'REPRODUCE'], attempts: [], blocked_reasons: ['Blocked by REPRODUCE', 'Waiting for WORKTREE, REPRODUCE'], artifacts: [] }
    ]
  }

  const reproState = stateOf(run.nodes.find(n => n.id === 'REPRODUCE'), run)
  assert.equal(reproState.state, 'out_of_scope')
  assert.equal(reproState.removed, true)
  assert.equal(reproState.reason, 'Removed from this workflow')

  const planState = stateOf(run.nodes.find(n => n.id === 'PLAN'), run)
  assert.equal(planState.state, 'pending')
  assert.doesNotMatch(planState.reason, /REPRODUCE|INVESTIGATE/i)
  assert.equal(planState.reason, 'Waiting for WORKTREE')
  assert.deepEqual(cleanBlockedReasons(run.nodes.find(n => n.id === 'PLAN'), run), ['Waiting for WORKTREE'])
  assert.equal(sanitizeWaitReason('Blocked by REPRODUCE', { dependencies: [] }, run), '')

  withFakeDom(({ textOf, walk }) => {
    const root = inspect({ run, preview: false, tab: 'Workflow', node: 'PLAN' })
    const allNodes = walk(root)
    const reproRow = allNodes.find(n => n.dataset?.id === 'REPRODUCE')
    assert.ok(reproRow, 'removed stage row exists')
    const reproStatus = walk(reproRow).find(n => n.className.includes('stage-status'))
    assert.equal(textOf(reproStatus), 'Removed')
    assert.doesNotMatch(textOf(reproRow), /\bBlocked\b/)

    const planRow = allNodes.find(n => n.dataset?.id === 'PLAN')
    assert.ok(planRow, 'downstream PLAN row exists')
    assert.doesNotMatch(textOf(planRow), /Blocked by REPRODUCE/i)
    assert.doesNotMatch(textOf(planRow), /Waiting for.*REPRODUCE/i)
  })

  // Preview sampleRun honors skips as skipped and omits removed stages.
  const library = sampleLibrary()
  const customPlan = layout(library, {
    ...entry(library, 'default').template,
    id: 'preview-custom', name: 'Preview custom', scope: 'personal', version: 1, finish: 'PUBLISH',
    removed: ['REPRODUCE'],
    skips: [{ node: 'INVESTIGATE', reason: 'Known bug' }]
  })
  const previewRun = sampleRun(samples[0], customPlan)
  assert.equal(previewRun.nodes.find(n => n.id === 'REPRODUCE'), undefined)
  const inv = previewRun.nodes.find(n => n.id === 'INVESTIGATE')
  assert.equal(inv.status, 'skipped')
  assert.equal(inv.run_state, 'skipped')
})

test('New Run and Review Run forms describe only active stages and accurately reflect removed and skipped stages', () => {
  const library = sampleLibrary()
  const trimmed = layout(library, {
    ...entry(library, 'default').template,
    id: 'lean-delivery', name: 'Lean delivery', scope: 'personal', version: 2, finish: 'DONE',
    removed: ['REPRODUCE', 'VALIDATE', 'REVIEW-APP'],
    settings: { INVESTIGATE: { enabled: true } },
    skips: [{ node: 'BOT-FEEDBACK', reason: 'No review bot on repo' }]
  })

  const doneCopy = launchExplanation(trimmed, { review: true })
  assert.match(doneCopy, /CI and description sync/)
  assert.doesNotMatch(doneCopy, /bot feedback|validation|review app/i)
  assert.equal(workflowChangesSummary(trimmed), 'Removed: Reproduce, Validate, Review app · Skipped: Bot feedback')

  const noPublish = layout(library, {
    ...entry(library, 'default').template,
    id: 'no-publish', name: 'No publish', scope: 'personal', version: 1, finish: 'DONE',
    removed: ['PUBLISH', 'CI-WATCH', 'BOT-FEEDBACK', 'VALIDATE', 'REVIEW-APP', 'DESC-SYNC']
  })
  assert.match(launchExplanation(noPublish, { review: true }), /finish at Done \(without Publish\)/)

  const verifyNoBuild = layout(library, {
    ...entry(library, 'default').template,
    id: 'verify-only', name: 'Verify only', scope: 'personal', version: 1, finish: 'VERIFY',
    removed: ['BUILD']
  })
  assert.match(launchExplanation(verifyNoBuild), /Verify locally without Build\./)

  // choices() carries steps, removed, and skips so New Run already reflects them before Review.
  const enrichedLibrary = { ...library, entries: [...library.entries, { template: trimmed, plan: trimmed }] }
  const pickedChoice = choices(enrichedLibrary).find(w => w.id === 'lean-delivery')
  assert.deepEqual(pickedChoice.removed, ['REPRODUCE', 'VALIDATE', 'REVIEW-APP'])
  assert.equal(pickedChoice.skips[0].node, 'BOT-FEEDBACK')

  const project = {
    github_repo: 'example/app', base: 'origin/main', pr_base: 'main',
    runner: 'claude', model: 'sonnet', run_budget_usd: 25, store: 'local', checks: 2,
    workflows: choices(enrichedLibrary)
  }

  withFakeDom(({ textOf, walk }) => {
    // New Run form (before clicking Review run) reflects removed/skipped stages accurately.
    const newForm = newRun({ preview: false, project }, 'GIR-10', 'lean-delivery')
    const newRoot = formView({ form: newForm, preview: false })
    const newText = textOf(newRoot)
    assert.match(newText, /Removed: Reproduce, Validate, Review app · Skipped: Bot feedback\./)
    assert.match(newText, /CI and description sync/)
    assert.doesNotMatch(newText, /bot feedback, validation, review app/i)

    // Review Run form lists removed stages outside the active <ol> and marks skipped steps.
    const reviewForm = {
      action: 'start', text: 'GIR-10', project, workflow: trimmed,
      plan: { ticket: { id: 'GIR-10', title: 'Ship lean flow' }, base_sha: 'a'.repeat(40), project, workflow: trimmed, fingerprint: 'b'.repeat(64), request_id: '11111111-1111-4111-8111-111111111111' }
    }
    const reviewRoot = formView({ form: reviewForm, preview: false })
    const ol = walk(reviewRoot).find(n => n.tag === 'ol')
    assert.ok(ol, 'workflow overview step list rendered')
    const activeListText = textOf(ol)
    assert.doesNotMatch(activeListText, /\bReproduce\b|\bValidate\b|\bReview app\b/)
    assert.match(activeListText, /Skipped · No review bot on repo/)
    const fullReviewText = textOf(reviewRoot)
    assert.match(fullReviewText, /Removed stages: Reproduce, Validate, Review app/)
    assert.match(fullReviewText, /1 skipped · 3 removed/)
  })
})

test('workspace auto-discovery supports config/orca.json at lowest priority after .giraffe/ configs', () => {
  assert.deepEqual(CONFIG_CANDIDATES, [
    '.giraffe/config.yml',
    '.giraffe/config.yaml',
    '.giraffe/config.json',
    'giraffe.json',
    'config/orca.json'
  ])

  const root = '/tmp/example-workspace'
  const withOnlyOrca = new Set([join(root, 'config/orca.json')])
  assert.equal(findWorkspaceConfig(root, p => withOnlyOrca.has(p)), join(root, 'config/orca.json'))

  const withDotGiraffeAndOrca = new Set([join(root, '.giraffe/config.yml'), join(root, 'config/orca.json')])
  assert.equal(findWorkspaceConfig(root, p => withDotGiraffeAndOrca.has(p)), join(root, '.giraffe/config.yml'))

  const withDotJsonAndOrca = new Set([join(root, '.giraffe/config.json'), join(root, 'config/orca.json')])
  assert.equal(findWorkspaceConfig(root, p => withDotJsonAndOrca.has(p)), join(root, '.giraffe/config.json'))
})

test('stopInfo and pauseGuide render human-readable red Stopped guides for RunLimitExceeded and BUILD sandbox denials', () => {
  const limitRun = {
    ...samples[0],
    status: 'paused',
    actions: ['resume', 'cancel'],
    error: 'Giraffe::RunLimitExceeded: run stopped at BUILD: reached max_build_attempts limit (5/5); inspect or raise max_build_attempts before resuming'
  }
  const limitStop = stopInfo(limitRun)
  assert.equal(limitStop.stopped, true)
  assert.equal(limitStop.kind, 'run_limit')
  assert.equal(limitStop.title, 'Stopped at build-attempt limit')
  assert.equal(limitStop.cap, 'max_build_attempts')
  assert.doesNotMatch(limitStop.summary, /Giraffe::RunLimitExceeded/)

  const modelLimit = stopInfo({
    status: 'paused',
    error: 'run stopped at INVESTIGATE: reached max_model_calls limit (60/60); inspect or raise max_model_calls before resuming',
    nodes: []
  })
  assert.equal(modelLimit.stopped, true)
  assert.equal(modelLimit.title, 'Stopped at model-call limit')

  const sandboxRun = {
    ...samples[0],
    status: 'paused',
    actions: ['resume', 'cancel'],
    error: 'Claude BUILD sandbox failed: EACCES: permission denied, open \'/opt/cache\' (BUILD sandbox blocked access; add needed paths to shell_writes, hosts to shell_domains, or set "build_sandbox": "off" in giraffe.json)'
  }
  const sandboxStop = stopInfo(sandboxRun)
  assert.equal(sandboxStop.stopped, true)
  assert.equal(sandboxStop.kind, 'sandbox')
  assert.equal(sandboxStop.title, 'Stopped by Build sandbox')
  assert.doesNotMatch(sandboxStop.summary, /\(BUILD sandbox blocked access/)

  withFakeDom(({ textOf }) => {
    const limitText = textOf(inspect({ run: limitRun, preview: false, tab: 'Workflow' }))
    assert.match(limitText, /Stopped at build-attempt limit/)
    assert.match(limitText, /safety ceiling \(5\/5\)/)
    assert.match(limitText, /max_build_attempts/)
    assert.doesNotMatch(limitText, /Giraffe::RunLimitExceeded/)

    const sandboxText = textOf(inspect({ run: sandboxRun, preview: false, tab: 'Workflow' }))
    assert.match(sandboxText, /Stopped by Build sandbox/)
    assert.match(sandboxText, /shell_writes/)
    assert.match(sandboxText, /shell_domains/)
    assert.match(sandboxText, /build_sandbox/)
  })
})

test('setup view, errorCard, and cleanErrorText guide configuration fixes and render doctor checks without raw JSON dumps', () => {
  assert.equal(cleanErrorText('{"error":"Bad config syntax"}'), 'Bad config syntax')
  assert.equal(cleanErrorText('{"code":"oops"}'), 'Giraffe returned an unexpected response. Refresh and try again.')

  withFakeDom(({ textOf }) => {
    const setupText = textOf(browser({ setup: true, preview: false, rows: [] }))
    assert.match(setupText, /\.giraffe\/config\.yml/)
    assert.match(setupText, /config\/orca\.json/)
    assert.match(setupText, /Preview zero-config demo/)

    const cfgErrText = textOf(errorCard({
      error: 'Add .giraffe/config.yml or config/orca.json to a local workspace, or configure paths in Settings → Plugins → Giraffe.',
      errorCode: 'configuration',
      workspaces: [{ id: 'a' }, { id: 'b' }]
    }))
    assert.match(cfgErrText, /Configuration needs attention/)
    assert.match(cfgErrText, /config\/orca\.json/)
    assert.match(cfgErrText, /Retry/)

    const cfgBrowserText = textOf(browser({ setup: false, preview: false, rows: [], errorCode: 'configuration' }))
    assert.match(cfgBrowserText, /Preview zero-config demo/)

    const doctorText = textOf(errorCard({
      error: 'Configuration checks failed.',
      errorCode: 'configuration',
      errorChecks: [
        { id: 'ruby_version', status: 'pass', summary: 'Ruby 3.4.2 meets >= 3.3 requirement', detail: null, fix: null },
        { id: 'config', status: 'fail', summary: 'Config file could not be parsed', detail: 'YAML syntax error on line 1', fix: 'Fix YAML syntax in .giraffe/config.yml' },
        { id: 'target_ruby', status: 'warn', summary: 'Target Ruby differs', detail: null, fix: 'Install Ruby 3.4.2' }
      ]
    }))
    assert.match(doctorText, /Config.*Config file could not be parsed/)
    assert.match(doctorText, /YAML syntax error on line 1/)
    assert.match(doctorText, /Fix YAML syntax in \.giraffe\/config\.yml/)
    assert.match(doctorText, /Ruby version.*Ruby 3\.4\.2/)
    assert.ok(doctorText.indexOf('Config file could not be parsed') < doctorText.indexOf('Ruby 3.4.2'), 'failing checks appear before passing checks')

    // sanitizeDoctorChecks strips host paths cleanly and rejects unsupported shapes.
    const cleaned = sanitizeDoctorChecks({
      ok: false,
      checks: [
        { id: 'config', status: 'fail', summary: 'Bad YAML', detail: 'Syntax error in /Users/dev/app/.giraffe/config.yml', fix: 'Fix /Users/dev/app/.giraffe/config.yml' },
        { id: 'repo', status: 'pass', summary: 'Git repository is ready', detail: '/Users/dev/app', fix: null }
      ]
    }, { configPath: '/Users/dev/app/.giraffe/config.yml', rootPath: '/Users/dev/app' })
    assert.equal(cleaned.ok, false)
    assert.equal(cleaned.checks[0].fix, 'Fix .giraffe/config.yml')
    assert.equal(cleaned.checks[1].detail, null)
    assert.ok(!JSON.stringify(cleaned).includes('/Users/dev'))
    assert.equal(sanitizeDoctorChecks({ error: 'unsupported' }), null)
  })
})

test('Publish-disabled default workflow uses observed capabilities for New Run launch copy', () => {
  const project = {
    github_repo: 'example/app', base: 'origin/main', pr_base: 'main',
    runner: 'claude', model: 'sonnet', run_budget_usd: 25, store: 'local', checks: 2,
    workflows: [
      { id: 'default', name: 'Default', scope: 'repository', version: 1, finish: 'DONE', digest: '1'.repeat(64) },
      { id: 'giraffe-adopt-pr', name: 'Adopt PR', scope: 'builtin', version: 1, finish: 'PLAN', digest: '2'.repeat(64) }
    ]
  }
  withFakeDom(({ textOf }) => {
    const form = newRun({ preview: false, project }, 'GIR-42', 'default')
    const text = textOf(formView({ form, preview: false }))
    assert.match(text, /Stop after.*Done \(no PR\)/)
    assert.match(text, /\(without Publish\)/)
    assert.doesNotMatch(text, /push a branch|open a draft PR|Deliver into/i)
  })
})

test('unconfirmed launch disables repository switching and rescanning while preserving pending request_id', () => {
  const pending = {
    issue: 'GIR-42',
    workflow_id: 'default',
    target: '0123456789abcdef',
    fingerprint: 'f'.repeat(64),
    request_id: '11111111-1111-4111-8111-111111111111'
  }
  const project = {
    github_repo: 'example/app', base: 'origin/main', pr_base: 'main',
    runner: 'claude', model: 'sonnet', run_budget_usd: 25, store: 'local', checks: 2,
    workflows: [{ id: 'default', name: 'Default', scope: 'repository', version: 1, finish: 'DONE', digest: '1'.repeat(64) }]
  }
  const workspaces = [
    { id: 'ws-a', name: 'app-a', branch: 'main', focused: true },
    { id: 'ws-b', name: 'app-b', branch: 'main', focused: false }
  ]
  const form = {
    action: 'start',
    text: 'GIR-42',
    project,
    workflow: project.workflows[0],
    pending,
    busy: false,
    plan: {
      ticket: { id: 'GIR-42', title: 'Test issue' },
      project,
      workflow: { ...project.workflows[0], steps: ['TRIAGE', 'DONE'], dependencies: { TRIAGE: [], DONE: ['TRIAGE'] }, nodes: [], settings: {} },
      base_sha: 'a'.repeat(40),
      fingerprint: pending.fingerprint,
      request_id: pending.request_id,
      target: pending.target
    }
  }
  assert.deepEqual(intent(form), pending)
  withFakeDom(() => {
    const view = formView({
      preview: false,
      form,
      workspaces,
      activeWorkspace: workspaces[0],
      focusedWorkspace: { ...workspaces[0], configured: true },
      pinned: false,
      target: { kind: 'focused', key: pending.target },
      targetKey: pending.target
    })
    const walk = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children || []).flatMap(walk)]
    const all = walk(view)
    const picker = all.find(n => n.id === 'repository')
    const rescan = all.find(n => n.dataset?.action === 'rescan-repositories')
    assert.ok(picker, 'repository picker exists')
    assert.ok(rescan, 'rescan button exists')
    assert.equal(picker.disabled, true)
    assert.equal(rescan.disabled, true)
  })
})
