import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import * as worker from '../worker.mjs'
import { discoverRuby } from '../bridge.mjs'
import { attemptModels, attemptTime } from '../panel/model.mjs'
import { browser } from '../panel/view.mjs'
import { formatCommand, formatStack, initCard } from '../panel/init-view.mjs'

function createPluginHarness({ workspaces = [], focusedId = null, settings = {}, lookup }) {
  const handlers = new Map()
  const orca = {
    settings: {
      get: async () => ({ ...settings }),
      onDidChange: () => ({ dispose() {} })
    },
    events: {
      on: () => ({ dispose() {} })
    },
    host: {
      call: async method => {
        if (method === 'workspace.list') return { workspaces, truncated: false }
        if (method === 'workspace.readContext') {
          const active = workspaces.find(w => w.id === focusedId) || workspaces[0] || null
          return active ? { workspaceId: active.id, displayName: active.name, branch: active.branch, terminals: [] } : null
        }
        throw new Error('Unexpected host call: ' + method)
      }
    },
    panels: {
      handle: (name, fn) => handlers.set(name, fn)
    }
  }
  const dispose = worker.register(orca, lookup || (async id => ({ id, title: 'Default ticket', description: '' })))
  const send = (action, input = {}) => {
    const fn = handlers.get('runs.' + action)
    if (!fn) throw new Error('Missing handler runs.' + action)
    return fn(input, { signal: new AbortController().signal })
  }
  return { send, dispose }
}

function installLocalGhStub(binDir, { rubyBin, stateFile, originDir, repoName }) {
  const script = `#!${rubyBin}
# frozen_string_literal: true
require "json"
require "open3"

STATE_FILE = ${JSON.stringify(stateFile)}
ORIGIN = ${JSON.stringify(originDir)}
REPO = ${JSON.stringify(repoName)}

def load_state
  File.exist?(STATE_FILE) ? JSON.parse(File.read(STATE_FILE)) : {"pr" => nil}
end

def save_state(state)
  File.write(STATE_FILE, JSON.generate(state))
end

def flag_value(name)
  idx = ARGV.index(name)
  idx ? ARGV[idx + 1] : nil
end

def origin_sha(branch)
  out, _err, st = Open3.capture3("git", "-C", ORIGIN, "rev-parse", "refs/heads/\#{branch}")
  raise "branch \#{branch} not pushed to origin" unless st.success?
  out.strip
end

def pr_payload(state)
  pr = state.fetch("pr")
  sha = origin_sha(pr.fetch("head"))
  {"node_id" => "PR_11", "number" => 11, "html_url" => "https://github.com/\#{REPO}/pull/11",
   "base" => {"ref" => pr.fetch("base")}, "head" => {"ref" => pr.fetch("head"), "sha" => sha},
   "draft" => true, "state" => "open", "body" => pr["body"].to_s, "updated_at" => "2026-01-01T00:00:00Z"}
end

state = load_state
case ARGV[0]
when "pr"
  body = flag_value("--body-file")&.then { |f| File.read(f) }
  if ARGV[1] == "create"
    state["pr"] = {"base" => flag_value("--base"), "head" => flag_value("--head"), "title" => flag_value("--title"), "body" => body}
    save_state(state)
    puts "https://github.com/\#{REPO}/pull/11"
  elsif ARGV[1] == "edit" && state["pr"]
    state["pr"]["body"] = body if body
    save_state(state)
  end
when "api"
  if ARGV.include?("graphql")
    puts JSON.generate([{"data" => {"repository" => {"pullRequest" => {"reviewThreads" => {"nodes" => []}}}}}])
  else
    endpoint = ARGV.last
    case endpoint
    when "repos/\#{REPO}"
      puts JSON.generate("node_id" => "R_1", "full_name" => REPO)
    when /\\Arepos\\/#{Regexp.escape(REPO)}\\/pulls\\?/
      puts JSON.generate(state["pr"] ? [[pr_payload(state)]] : [[]])
    when "repos/\#{REPO}/pulls/11"
      puts JSON.generate(pr_payload(state))
    when /\\Arepos\\/#{Regexp.escape(REPO)}\\/commits\\/([0-9a-f]+)\\/check-runs/
      sha = Regexp.last_match(1)
      puts JSON.generate([{"check_runs" => [{"id" => 902, "name" => "ci/unit", "status" => "completed",
        "conclusion" => "success", "head_sha" => sha,
        "started_at" => "2026-01-01T00:00:01Z", "completed_at" => "2026-01-01T00:00:05Z",
        "details_url" => "https://github.com/\#{REPO}/actions/runs/55502/job/1"}]}])
    when /\\/statuses\\?/, /\\/comments/, /\\/reviews/
      puts JSON.generate([[]])
    else
      abort "unhandled gh api endpoint: \#{endpoint}"
    end
  end
else
  exit 0
end
`
  const ghPath = join(binDir, 'gh')
  writeFileSync(ghPath, script)
  chmodSync(ghPath, 0o755)
  const claudePath = join(binDir, 'claude')
  writeFileSync(claudePath, '#!/bin/sh\nexit 0\n')
  chmodSync(claudePath, 0o755)
}

function scriptedLifecyclePayload() {
  const clauses = ['outcome:fix', 'constraint:existing']
  const outcomeRegister = {
    why: 'Return the expected greeting for callers.',
    actors: [{ id: 'actor:user', situation: 'Calling the greeting library.' }],
    positive_postconditions: [{ id: clauses[0], statement: 'Library returns expected greeting value.' }],
    negative_face: [{ id: clauses[1], statement: 'Public signature stays unchanged.' }],
    declared_gaps: []
  }
  const triageClear = {
    questions: [],
    summary: 'Fix Greeter.greet return value',
    ui: false,
    bug: false,
    outcome_register: outcomeRegister
  }
  const plan = {
    questions: [],
    ui: false,
    implementation_plan: {
      steps: [{
        id: 'fix-greeter',
        classification: 'CONFORM',
        intent: 'Update Greeter.greet to return hello',
        outcome_ids: clauses,
        evidence: [{ role: 'existing_pattern', kind: 'codebase', ref: 'lib/greeter.rb:1', claim: 'Target method' }]
      }]
    },
    test_plan: {
      coverage: clauses.map(id => ({ outcome_id: id, status: 'planned', planned_node: 'VERIFY', strategy: 'Run Minitest' }))
    }
  }
  const audit = {
    questions: [],
    clauses: clauses.map(id => ({ clause_id: id, verdict: 'met', evidence: [{ ref: 'lib/greeter.rb:2', note: 'Minitest passes' }] })),
    missed: [],
    screens: []
  }
  return {
    triage: [{ questions: ['Should greeting be lowercase?', 'Keep existing greeting contract?'] }, triageClear],
    investigate: Array.from({ length: 3 }, () => ({ questions: [], summary: 'Greeter.greet returns wrong string', findings: [] })),
    plan: [plan],
    build: [{
      output: { questions: [], summary: 'Fixed Greeter.greet to return hello' },
      writes: { 'lib/greeter.rb': "module Greeter\n  def self.greet\n    'hello'\n  end\nend\n" }
    }],
    review: Array.from({ length: 2 }, () => ({ questions: [], summary: 'Clean minimal fix', findings: [] })),
    audit: Array.from({ length: 2 }, () => audit),
    pr_body: Array.from({ length: 3 }, () => ({ questions: [], title: 'Fix Greeter.greet', body: '## Description\nReturns hello.\n\n## Notes\nMinitest passes.' }))
  }
}

async function pollUntil(send, runId, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await send('observe', { id: runId })
    const run = last.run
    if (run && predicate(run)) return last
    if (run && (run.status === 'failed' || run.status === 'cancelled' || (run.status === 'paused' && run.error))) {
      throw new Error(`Run stopped unexpectedly (${run.status}): ${run.error || JSON.stringify(run.nodes?.map(n => [n.id, n.status, n.reason]))}\nevents=${JSON.stringify(run.events?.slice(-8))}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for run ${runId}; last status=${last?.run?.status}, actions=${JSON.stringify(last?.run?.actions)}`)
}

test('unmocked turnkey plugin E2E: unconfigured Ruby repo -> init_preview -> init_write -> doctor -> workflows -> start -> answer -> approve -> Delivered + artifacts + attempt timing/models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-turnkey-plugin-e2e-'))
  const bare = join(dir, 'origin.git')
  const repo = join(dir, 'ruby-greeter')
  const binDir = join(dir, 'bin')
  const prevPath = process.env.PATH || ''

  try {
    const rubyBin = await discoverRuby()
    assert.ok(rubyBin, 'Ruby 3.3+ must be discovered for unmocked bundled E2E')

    mkdirSync(binDir, { recursive: true })
    installLocalGhStub(binDir, {
      rubyBin,
      stateFile: join(dir, 'gh-state.json'),
      originDir: bare,
      repoName: 'example/ruby-greeter'
    })
    process.env.PATH = `${binDir}${delimiter}${prevPath}`

    // 1. Create a brand-new real git repo with failing Ruby Minitest and ZERO Giraffe config.
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare])
    mkdirSync(join(repo, 'lib'), { recursive: true })
    mkdirSync(join(repo, 'test'), { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Turnkey E2E'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'turnkey@example.test'])
    execFileSync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', bare])
    writeFileSync(join(repo, 'lib/greeter.rb'), "module Greeter\n  def self.greet\n    'wrong'\n  end\nend\n")
    writeFileSync(join(repo, 'test/greeter_test.rb'), [
      "require 'minitest/autorun'",
      "require_relative '../lib/greeter'",
      'class GreeterTest < Minitest::Test',
      '  def test_greet',
      "    assert_equal('hello', Greeter.greet)",
      '  end',
      'end',
      ''
    ].join('\n'))
    writeFileSync(join(repo, 'README.md'), '# Ruby Greeter\n')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'Initial failing test'])
    execFileSync('git', ['-C', repo, 'push', '-q', '-u', 'origin', 'main'])
    execFileSync('git', ['-C', repo, 'remote', 'set-head', 'origin', 'main'])

    assert.equal(existsSync(join(repo, '.giraffe')), false, 'repo starts with zero Giraffe config')

    // 2. Boot real plugin worker with EMPTY settings {} pointing at the unconfigured repo.
    const lookup = async id => ({ id, title: 'Fix Greeter.greet', description: 'Make Greeter.greet return hello.' })
    const { send, dispose } = createPluginHarness({
      settings: {},
      focusedId: 'ws-ruby',
      workspaces: [{ id: 'ws-ruby', kind: 'worktree', name: 'ruby-greeter', path: repo, branch: 'main', hostId: 'local' }],
      lookup
    })

    try {
      const setupObs = await send('observe', {})
      assert.equal(setupObs.setup, true)
      assert.equal(setupObs.unconfigured_workspace?.id, 'ws-ruby')
      assert.equal(setupObs.unconfigured_workspace?.name, 'ruby-greeter')
      assert.ok(!JSON.stringify(setupObs).includes(dir), 'setup observe must not leak host path')

      // Real unmocked init_preview via bundled vendor/giraffe-rb/bin/giraffe control.
      const preview = await send('init_preview', { workspace_id: 'ws-ruby' })
      assert.equal(preview.ok, true)
      assert.equal(preview.exists, false)
      assert.equal(preview.config_path, '.giraffe/config.yml')
      assert.equal(preview.detected.stack, 'ruby')
      assert.equal(preview.detected.base, 'origin/main')
      assert.equal(preview.detected.runner, 'claude')
      assert.ok(preview.detected.checks.length >= 1, 'detected Minitest check')
      assert.ok(Array.isArray(preview.detected.spec_command) && preview.detected.spec_command.length >= 2)
      assert.match(preview.yaml, /base:\s*origin\/main/)
      assert.equal(preview.doctor_preview?.ok, true)
      assert.equal(existsSync(join(repo, '.giraffe')), false, 'init_preview must not write files')
      assert.ok(!JSON.stringify(preview).includes(dir), 'init_preview must not leak host path')

      // 3. Real unmocked init_write -> writes .giraffe/config.yml + live doctor.ok === true + auto-discovery & observe.
      const written = await send('init_write', { workspace_id: 'ws-ruby', force: false })
      assert.equal(written.ok, true)
      assert.equal(written.written, true)
      assert.equal(written.config_path, '.giraffe/config.yml')
      assert.equal(written.doctor?.ok, true, `expected doctor.ok === true, got: ${JSON.stringify(written.doctor)}`)
      assert.equal(written.active_workspace?.id, 'ws-ruby')
      assert.equal(written.observe?.schema_version, 1)
      assert.deepEqual(written.observe?.runs, [])
      assert.ok(!JSON.stringify(written).includes(dir), 'init_write must not leak host path')

      const cfgPath = join(repo, '.giraffe/config.yml')
      assert.equal(existsSync(cfgPath), true, '.giraffe/config.yml written on disk')

      // Subsequent observe with EMPTY settings {} auto-discovers the newly initialized repo immediately.
      const liveObs = await send('observe', {})
      assert.equal(liveObs.schema_version, 1)
      assert.equal(liveObs.setup, undefined)
      assert.equal(liveObs.active_workspace?.id, 'ws-ruby')
      assert.deepEqual(liveObs.runs, [])

      // Refuses overwrite when force: false without leaking host paths.
      const duplicate = await send('init_write', { workspace_id: 'ws-ruby', force: false })
      assert.equal(duplicate.code, 'init_exists')
      assert.ok(!JSON.stringify(duplicate).includes(dir))

      // 4. Switch initialized config to scripted runner + Human Approval + DONE so we execute
      // real worktree edits, real Minitest checks, real answer/approve gates, and Delivered artifacts offline.
      const scriptPath = join(dir, 'script.json')
      writeFileSync(scriptPath, JSON.stringify(scriptedLifecyclePayload()))
      const generatedYaml = readFileSync(cfgPath, 'utf8')
      const updatedYaml = generatedYaml
        .replace(/^runner:.*$/m, 'runner: scripted')
        .replace(/workflow:\n\s+finish:\s*VERIFY\n?/m, '') +
        [
          `script: ${JSON.stringify(scriptPath)}`,
          'github_repo: example/ruby-greeter',
          'poll_seconds: 0.05',
          'wait_timeout: 5',
          ...(process.platform !== 'darwin' ? ['sandbox_checks: false', 'build_sandbox: "off"'] : []),
          'workflow:',
          '  finish: DONE',
          '  nodes:',
          '    - id: w-approve-publish',
          '      kind: approval',
          '      name: Human Approval',
          '      before: PUBLISH',
          '      after: []',
          '      prompt: "Approve publish?"',
          ''
        ].join('\n')
      writeFileSync(cfgPath, updatedYaml)

      // Real workflows + review + start through plugin worker.
      const lib = await send('workflows', {})
      assert.ok(lib.entries.some(e => e.template.id === 'default'))

      const rev = await send('review', { issue: 'TURN-1', workflow_id: 'default' })
      assert.equal(rev.ticket.id, 'TURN-1')
      assert.match(rev.fingerprint, /^[0-9a-f]{64}$/)

      const started = await send('start', {
        issue: 'TURN-1',
        workflow_id: 'default',
        request_id: rev.request_id,
        fingerprint: rev.fingerprint
      })
      assert.equal(started.status, 'accepted')

      // Wait for TRIAGE questions and answer them atomically via runs.answer + runs.resume.
      const asking = await pollUntil(send, started.run_id, run => run.actions?.includes('answer'))
      assert.equal(asking.run.status, 'waiting_for_answers')
      assert.equal(asking.run.questions.length, 2)

      const answered = await send('answer', {
        id: started.run_id,
        revision: asking.run.revision,
        request_id: randomUUID(),
        answers: asking.run.questions.map(q => ({ question_id: q.id, answer: 'Yes, keep lowercase hello and Greeter.' }))
      })
      assert.equal(answered.status, 'accepted')

      const afterAnswer = await send('observe', { id: started.run_id })
      const resumed1 = await send('resume', {
        id: started.run_id,
        revision: afterAnswer.run.revision,
        request_id: randomUUID()
      })
      assert.equal(resumed1.status, 'accepted')

      // Wait for Human Approval gate before PUBLISH, approve + resume -> Delivered!
      const awaitingApproval = await pollUntil(send, started.run_id, run =>
        run.status === 'delivered' || run.actions?.includes('approve')
      )
      assert.ok(awaitingApproval.run.actions.includes('approve'), 'Human Approval gate paused before PUBLISH')
      const approvalQ = awaitingApproval.run.questions.find(q => q.kind === 'approval')
      assert.ok(approvalQ?.id, 'approval question present')

      const approved = await send('approve', {
        id: started.run_id,
        revision: awaitingApproval.run.revision,
        request_id: randomUUID(),
        question_id: approvalQ.id
      })
      assert.equal(approved.status, 'accepted')

      const afterApprove = await send('observe', { id: started.run_id })
      const resumed2 = await send('resume', {
        id: started.run_id,
        revision: afterApprove.run.revision,
        request_id: randomUUID()
      })
      assert.equal(resumed2.status, 'accepted')

      // Wait for Delivered!
      const delivered = await pollUntil(send, started.run_id, run => run.status === 'delivered')
      assert.equal(delivered.run.status, 'delivered')

      // Verify real Minitest verification artifact and done_manifest artifact via runs.artifact.
      const allArtifacts = delivered.run.nodes.flatMap(n => n.artifacts || [])
      const verifyMeta = allArtifacts.find(a => a.family === 'verification' && a.status === 'current')
      assert.ok(verifyMeta?.artifact_id, 'current verification artifact recorded')
      const verifyArt = await send('artifact', { id: started.run_id, artifact_id: verifyMeta.artifact_id })
      assert.equal(verifyArt.family, 'verification')
      assert.equal(verifyArt.content_sha256, verifyMeta.content_sha256)
      assert.equal(verifyArt.content.checks?.[0]?.exit_code, 0, 'real Minitest check passed with exit_code 0')

      const doneMeta = allArtifacts.find(a => a.family === 'done_manifest')
      assert.ok(doneMeta?.artifact_id, 'done_manifest artifact recorded')
      const doneArt = await send('artifact', { id: started.run_id, artifact_id: doneMeta.artifact_id })
      assert.equal(doneArt.content.status, 'delivered')

      // Verify PR #3 parity: real per-attempt elapsed times & recorded models on observed attempts.
      const buildNode = delivered.run.nodes.find(n => n.id === 'BUILD')
      assert.ok(buildNode?.attempts?.length >= 1, 'BUILD has recorded attempt')
      assert.ok(buildNode.attempts[0].started_at && buildNode.attempts[0].finished_at, 'BUILD attempt records start and end timestamps')
      const buildTime = attemptTime(buildNode.attempts[0], delivered.run)
      assert.ok(!buildTime.unknown, 'finished BUILD attempt has known elapsed duration')
      assert.equal(buildTime.live, false)
      assert.match(buildTime.text, /^\d+[smh]/)

      const triageNode = delivered.run.nodes.find(n => n.id === 'TRIAGE')
      const triageModels = attemptModels(triageNode.attempts[0], delivered.run)
      assert.deepEqual(triageModels.now, [], 'completed attempt has no running-now models')
      assert.ok(Array.isArray(triageModels.history), 'attemptModels returns history array cleanly')
      // Verify PR #3 failed/interrupted recorded model parity on attemptModels.
      const withModels = attemptModels({
        active: false,
        active_models: ['sonnet'],
        model_history: [{ model: 'sonnet', state: 'failed' }, { model: 'opus', state: 'completed' }]
      }, delivered.run)
      assert.deepEqual(withModels.now, [])
      assert.deepEqual(withModels.history, [
        { model: 'sonnet', state: 'failed' },
        { model: 'opus', state: 'completed' }
      ])
    } finally {
      dispose()
    }
  } finally {
    process.env.PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  }
})

test('older external giraffePath without init_preview/init_write returns unsupported and initCard falls back cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-legacy-init-'))
  const repo = join(dir, 'legacy-repo')
  mkdirSync(repo, { recursive: true })
  const legacyBin = join(dir, 'legacy-giraffe.mjs')
  writeFileSync(legacyBin, [
    "import { readFileSync } from 'node:fs'",
    "const req = JSON.parse(readFileSync(0, 'utf8') || '{}')",
    "if (req.action === 'init_preview' || req.action === 'init_write') {",
    "  process.stderr.write(JSON.stringify({ code: 'configuration' }))",
    '  process.exit(1)',
    '}',
    "process.stderr.write(JSON.stringify({ code: 'configuration' }))",
    'process.exit(1)',
    ''
  ].join('\n'))

  const { send, dispose } = createPluginHarness({
    settings: { giraffePath: legacyBin, rubyPath: process.execPath },
    focusedId: 'ws-legacy',
    workspaces: [{ id: 'ws-legacy', kind: 'worktree', name: 'legacy-repo', path: repo, branch: 'main', hostId: 'local' }]
  })

  try {
    const obs = await send('observe', {})
    assert.equal(obs.setup, true)
    assert.equal(obs.unconfigured_workspace?.id, 'ws-legacy')

    const preview = await send('init_preview', { workspace_id: 'ws-legacy' })
    assert.equal(preview.code, 'init_unsupported')
    assert.equal(preview.unsupported, true)
    assert.ok(!JSON.stringify(preview).includes(dir))

    const writeRes = await send('init_write', { workspace_id: 'ws-legacy', force: false })
    assert.equal(writeRes.code, 'init_unsupported')
    assert.equal(writeRes.unsupported, true)
  } finally {
    dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('init-view formats stacks/commands, renders turnkey init card with YAML preview, and falls back when unsupported', () => {
  assert.equal(formatStack('ruby'), 'Ruby')
  assert.equal(formatStack('rails'), 'Ruby on Rails')
  assert.equal(formatStack('node'), 'Node')
  assert.equal(formatStack('python'), 'Python')
  assert.equal(formatStack('go'), 'Go')
  assert.equal(formatStack('rust'), 'Rust')
  assert.equal(formatCommand(['ruby', '-Itest', '-e', 'puts "hi"']), 'ruby -Itest -e "puts \\"hi\\""')

  const prevDoc = globalThis.document
  const makeNode = tag => ({
    tag: tag.toLowerCase(),
    className: '',
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue
        this.children.push(typeof item === 'object' ? item : { text: String(item) })
      }
    },
    setAttribute(k, v) { this.attributes[k] = String(v) }
  })
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  globalThis.document = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag)
  }
  try {
    const readyText = textOf(browser({
      setup: true,
      preview: false,
      rows: [],
      unconfiguredWorkspace: { id: 'ws-1', name: 'ruby-greeter', branch: 'main' },
      unconfiguredWorkspaces: [{ id: 'ws-1', name: 'ruby-greeter', branch: 'main' }],
      initPreview: {
        ok: true,
        config_path: '.giraffe/config.yml',
        detected: {
          stack: 'ruby',
          base: 'main',
          runner: 'claude',
          available_runners: ['claude'],
          checks: [['ruby', '-Itest', '-e', 'Dir.glob("test/**/*_test.rb")']],
          spec_command: ['ruby', '-Itest', '{spec}'],
          lint: []
        },
        yaml: 'base: main\npr_base: main\nrunner: claude\n',
        doctor_preview: { ok: true, checks: [{ id: 'config', status: 'pass', summary: 'Valid' }] }
      }
    }))
    assert.match(readyText, /Initialize Giraffe in this repo/)
    assert.match(readyText, /Ruby/)
    assert.match(readyText, /ruby-greeter/)
    assert.match(readyText, /Initialize \.giraffe\/config\.yml/)
    assert.match(readyText, /Copy YAML/)
    assert.match(readyText, /Preview zero-config demo/)
    assert.match(readyText, /Doctor ready/)

    const fallbackText = textOf(initCard({
      setup: true,
      unconfiguredWorkspace: { id: 'ws-1', name: 'legacy-repo', branch: 'main' },
      initUnsupported: true
    }))
    assert.match(fallbackText, /Connect a workspace/)
    assert.match(fallbackText, /Preview zero-config demo/)
    assert.doesNotMatch(fallbackText, /Initialize \.giraffe\/config\.yml/)
  } finally {
    globalThis.document = prevDoc
  }
})
