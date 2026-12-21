import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import * as worker from '../worker.mjs'
import { discoverRuby } from '../bridge.mjs'
import { readable } from '../panel/artifact.mjs'
import { initCard } from '../panel/init-view.mjs'
import { browser } from '../panel/view.mjs'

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

function installToolStubs(binDir, { rubyBin, stateFile = null, originDir = null, repoName = null } = {}) {
  const claudePath = join(binDir, 'claude')
  writeFileSync(claudePath, '#!/bin/sh\nexit 0\n')
  chmodSync(claudePath, 0o755)

  if (!stateFile || !originDir || !repoName) return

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
  {"node_id" => "PR_21", "number" => 21, "html_url" => "https://github.com/\#{REPO}/pull/21",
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
    puts "https://github.com/\#{REPO}/pull/21"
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
    when "repos/\#{REPO}/pulls/21"
      puts JSON.generate(pr_payload(state))
    when /\\Arepos\\/#{Regexp.escape(REPO)}\\/commits\\/([0-9a-f]+)\\/check-runs/
      sha = Regexp.last_match(1)
      puts JSON.generate([{"check_runs" => [{"id" => 912, "name" => "ci/unit", "status" => "completed",
        "conclusion" => "success", "head_sha" => sha,
        "started_at" => "2026-01-01T00:00:01Z", "completed_at" => "2026-01-01T00:00:05Z",
        "details_url" => "https://github.com/\#{REPO}/actions/runs/55512/job/1"}]}])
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
}

function scriptedFixPayload({ summary, ref, filePath, fixedCode, testNote }) {
  const clauses = ['outcome:fix', 'constraint:existing']
  const outcomeRegister = {
    why: summary,
    actors: [{ id: 'actor:user', situation: 'Calling the package API.' }],
    positive_postconditions: [{ id: clauses[0], statement: summary }],
    negative_face: [{ id: clauses[1], statement: 'Existing signature stays unchanged.' }],
    declared_gaps: []
  }
  const triageClear = {
    questions: [],
    summary,
    ui: false,
    bug: false,
    outcome_register: outcomeRegister
  }
  const plan = {
    questions: [],
    ui: false,
    implementation_plan: {
      steps: [{
        id: 'apply-fix',
        classification: 'CONFORM',
        intent: summary,
        outcome_ids: clauses,
        evidence: [{ role: 'existing_pattern', kind: 'codebase', ref, claim: 'Target file' }]
      }]
    },
    test_plan: {
      coverage: clauses.map(id => ({ outcome_id: id, status: 'planned', planned_node: 'VERIFY', strategy: testNote }))
    }
  }
  const audit = {
    questions: [],
    clauses: clauses.map(id => ({ clause_id: id, verdict: 'met', evidence: [{ ref, note: testNote }] })),
    missed: [],
    screens: []
  }
  return {
    triage: [triageClear],
    investigate: Array.from({ length: 3 }, () => ({ questions: [], summary, findings: [] })),
    plan: [plan],
    build: [{
      output: { questions: [], summary },
      writes: { [filePath]: fixedCode }
    }],
    review: Array.from({ length: 2 }, () => ({ questions: [], summary: 'Clean fix', findings: [] })),
    audit: Array.from({ length: 2 }, () => audit),
    pr_body: Array.from({ length: 3 }, () => ({ questions: [], title: summary, body: `## Description\n${summary}\n\n## Notes\n${testNote}` }))
  }
}

async function pollUntil(send, runId, predicate, timeoutMs = 90000) {
  const started = Date.now()
  const deadline = started + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await send('observe', { id: runId })
    const run = last.run
    if (run && predicate(run)) return last
    if (run && (run.status === 'failed' || run.status === 'cancelled' || (run.status === 'paused' && run.error))) {
      throw new Error(`Run stopped unexpectedly (${run.status}): ${run.error || JSON.stringify(run.nodes?.map(n => [n.id, n.status, n.reason]))}\nevents=${JSON.stringify(run.events)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const activeNodes = (last?.run?.nodes || [])
    .filter(n => n.status !== 'pending' && n.status !== 'blocked')
    .map(n => [n.id, n.status])
  throw new Error(`Timed out waiting for run ${runId} after ${Date.now() - started}ms; last status=${last?.run?.status}, actions=${JSON.stringify(last?.run?.actions)}, nodes=${JSON.stringify(activeNodes)}`)
}

function withFakeDom(fn) {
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
  try { return fn({ textOf }) } finally { globalThis.document = prevDoc }
}

test('Scenario 1 (unmocked messy-repo plugin E2E): monorepo subdir apps/billing cold-start -> init -> doctor -> WORKTREE -> BUILD -> VERIFY -> Delivered + worktree_manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-messy-monorepo-e2e-'))
  const bare = join(dir, 'origin.git')
  const monorepo = join(dir, 'acme-monorepo')
  const billing = join(monorepo, 'apps', 'billing')
  const binDir = join(dir, 'bin')
  const prevPath = process.env.PATH || ''

  try {
    const rubyBin = await discoverRuby()
    assert.ok(rubyBin, 'Ruby 3.3+ must be discovered for unmocked bundled E2E')

    mkdirSync(binDir, { recursive: true })
    installToolStubs(binDir, {
      rubyBin,
      stateFile: join(dir, 'gh-state.json'),
      originDir: bare,
      repoName: 'example/monorepo'
    })
    process.env.PATH = `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${prevPath}`

    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare])
    mkdirSync(join(monorepo, 'apps/web'), { recursive: true })
    mkdirSync(join(billing, 'lib'), { recursive: true })
    mkdirSync(join(billing, 'test'), { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', monorepo])
    execFileSync('git', ['-C', monorepo, 'config', 'user.name', 'Messy E2E'])
    execFileSync('git', ['-C', monorepo, 'config', 'user.email', 'messy@example.test'])
    execFileSync('git', ['-C', monorepo, 'config', 'commit.gpgsign', 'false'])
    execFileSync('git', ['-C', monorepo, 'remote', 'add', 'origin', bare])
    writeFileSync(join(monorepo, 'apps/web/README.md'), '# Web App\n')
    writeFileSync(join(billing, 'README.md'), '# Billing Package\n')
    writeFileSync(join(billing, 'lib/invoice.rb'), 'module Invoice\n  def self.total(cents)\n    cents - 1\n  end\nend\n')
    writeFileSync(join(billing, 'test/invoice_test.rb'), [
      "require 'minitest/autorun'",
      "require_relative '../lib/invoice'",
      'class InvoiceTest < Minitest::Test',
      '  def test_total',
      '    assert_equal(500, Invoice.total(500))',
      '  end',
      'end',
      ''
    ].join('\n'))
    execFileSync('git', ['-C', monorepo, 'add', '.'])
    execFileSync('git', ['-C', monorepo, 'commit', '-q', '-m', 'Initial monorepo'])
    execFileSync('git', ['-C', monorepo, 'push', '-q', '-u', 'origin', 'main'])
    execFileSync('git', ['-C', monorepo, 'remote', 'set-head', 'origin', 'main'])

    assert.equal(existsSync(join(billing, '.giraffe')), false)
    assert.equal(existsSync(join(monorepo, '.giraffe')), false)

    const { send, dispose } = createPluginHarness({
      settings: {},
      focusedId: 'ws-mono-billing',
      workspaces: [{ id: 'ws-mono-billing', kind: 'worktree', name: 'billing', path: billing, branch: 'main', hostId: 'local' }],
      lookup: async id => ({ id, title: 'Fix billing invoice total', description: 'Return exact cents.' })
    })

    try {
      const setupObs = await send('observe', {})
      assert.equal(setupObs.setup, true)
      assert.equal(setupObs.unconfigured_workspace?.id, 'ws-mono-billing')

      const preview = await send('init_preview', { workspace_id: 'ws-mono-billing' })
      assert.equal(preview.ok, true)
      assert.equal(preview.detected.stack, 'ruby')
      assert.equal(preview.detected.repo_subdir, 'apps/billing')
      assert.equal(preview.detected.monorepo_root, 'acme-monorepo')
      assert.equal(preview.doctor_preview?.ok, true)
      assert.ok(!JSON.stringify(preview).includes(dir), 'init_preview must not leak host path')

      // Verify initCard surfaces both monorepo root and scoped package subdir.
      const cardText = withFakeDom(({ textOf }) => textOf(browser({
        setup: true,
        preview: false,
        rows: [],
        unconfiguredWorkspace: setupObs.unconfigured_workspace,
        unconfiguredWorkspaces: setupObs.unconfigured_workspaces,
        initPreview: preview
      })))
      assert.match(cardText, /Initialize Giraffe in this repo/)
      assert.match(cardText, /Monorepo/)
      assert.match(cardText, /acme-monorepo/)
      assert.match(cardText, /apps\/billing/)

      const written = await send('init_write', { workspace_id: 'ws-mono-billing', force: false })
      assert.equal(written.ok, true)
      assert.equal(written.written, true)
      assert.equal(written.doctor?.ok, true, `expected doctor.ok === true, got: ${JSON.stringify(written.doctor)}`)
      assert.equal(written.detected.repo_subdir, 'apps/billing')
      assert.equal(written.detected.monorepo_root, 'acme-monorepo')
      assert.equal(written.active_workspace?.id, 'ws-mono-billing')
      assert.equal(written.observe?.schema_version, 1)
      assert.ok(!JSON.stringify(written).includes(dir), 'init_write must not leak host path')

      const cfgPath = join(billing, '.giraffe/config.yml')
      assert.equal(existsSync(cfgPath), true, 'config written inside apps/billing/.giraffe/config.yml')
      assert.equal(existsSync(join(monorepo, '.giraffe')), false, 'monorepo root stays clean')

      const autoObs = await send('observe', {})
      assert.equal(autoObs.schema_version, 1)
      assert.equal(autoObs.active_workspace?.id, 'ws-mono-billing')

      const scriptPath = join(dir, 'mono-script.json')
      writeFileSync(scriptPath, JSON.stringify(scriptedFixPayload({
        summary: 'Return exact cents in Invoice.total',
        ref: 'lib/invoice.rb:1',
        filePath: 'lib/invoice.rb',
        fixedCode: 'module Invoice\n  def self.total(cents)\n    cents\n  end\nend\n',
        testNote: 'Minitest passes inside billing subdir'
      })))
      const generatedYaml = readFileSync(cfgPath, 'utf8')
      const updatedYaml = generatedYaml
        .replace(/^runner:.*$/m, 'runner: scripted')
        .replace(/workflow:\n\s+finish:\s*VERIFY\n?/m, '') +
        [
          `script: ${JSON.stringify(scriptPath)}`,
          'github_repo: example/monorepo',
          'poll_seconds: 0.05',
          'wait_timeout: 5',
          ...(process.platform !== 'darwin' ? ['sandbox_checks: false', 'build_sandbox: "off"'] : []),
          'workflow:',
          '  finish: DONE',
          ''
        ].join('\n')
      writeFileSync(cfgPath, updatedYaml)

      const rev = await send('review', { issue: 'MONO-1', workflow_id: 'default' })
      const started = await send('start', {
        issue: 'MONO-1',
        workflow_id: 'default',
        request_id: rev.request_id,
        fingerprint: rev.fingerprint
      })
      assert.equal(started.status, 'accepted')

      const delivered = await pollUntil(send, started.run_id, run => run.status === 'delivered')
      assert.equal(delivered.run.status, 'delivered')

      const tree = join(billing, '.giraffe', 'runs', started.run_id, 'worktree')
      assert.equal(existsSync(join(tree, 'apps/web/README.md')), true, 'full monorepo worktree checked out')
      assert.match(readFileSync(join(tree, 'apps/billing/lib/invoice.rb'), 'utf8'), /def self\.total\(cents\)\n\s+cents/)

      const allArtifacts = delivered.run.nodes.flatMap(n => n.artifacts || [])
      const wtMeta = allArtifacts.find(a => a.family === 'worktree_manifest' && a.status === 'current')
      assert.ok(wtMeta?.artifact_id, 'worktree_manifest artifact recorded')
      const wtArt = await send('artifact', { id: started.run_id, artifact_id: wtMeta.artifact_id })
      assert.equal(wtArt.family, 'worktree_manifest')
      assert.match(wtArt.content.branch, /^giraffe\//)
      assert.match(wtArt.content.base_sha, /^[0-9a-f]{40}$/)

      const verifyMeta = allArtifacts.find(a => a.family === 'verification' && a.status === 'current')
      const verifyArt = await send('artifact', { id: started.run_id, artifact_id: verifyMeta.artifact_id })
      assert.equal(verifyArt.content.checks?.[0]?.exit_code, 0, 'real Minitest inside apps/billing passed')

      const doneMeta = allArtifacts.find(a => a.family === 'done_manifest')
      const doneArt = await send('artifact', { id: started.run_id, artifact_id: doneMeta.artifact_id })
      assert.equal(doneArt.content.status, 'delivered')
    } finally {
      dispose()
    }
  } finally {
    process.env.PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Scenario 2 (unmocked messy-repo plugin E2E): dirty local-only trunk Node repo -> init_write -> WORKTREE hydrates node_modules & skips .env -> node --test passes -> primary WIP untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-messy-trunk-e2e-'))
  const repo = join(dir, 'local-trunk-node')
  const binDir = join(dir, 'bin')
  const prevPath = process.env.PATH || ''

  const dirtyEdit = "const { factor } = require('fake-pkg')\n// uncommitted WIP in primary checkout\nmodule.exports = { compute: (n) => n + factor + 99 }\n"
  const scratchContent = 'unsaved local developer notes\n'

  try {
    mkdirSync(binDir, { recursive: true })
    installToolStubs(binDir)
    process.env.PATH = `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${prevPath}`

    mkdirSync(join(repo, 'lib'), { recursive: true })
    mkdirSync(join(repo, 'test'), { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'trunk', repo])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Messy Trunk'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'trunk@example.test'])
    execFileSync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])

    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.env\nsetup.marker\n')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'local-trunk-node', scripts: { test: 'node --test' } }, null, 2) + '\n')
    writeFileSync(join(repo, 'lib/app.js'), "const { factor } = require('fake-pkg')\nmodule.exports = { compute: (n) => n + factor }\n")
    writeFileSync(join(repo, 'test/app.test.js'), [
      "const test = require('node:test')",
      "const assert = require('node:assert/strict')",
      "const { compute } = require('../lib/app.js')",
      "test('computes using hydrated fake-pkg', () => assert.equal(compute(4), 40))",
      ''
    ].join('\n'))
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'Initial local trunk'])

    // Seed gitignored node_modules + .env secret + uncommitted tracked WIP + untracked scratch.tmp.
    mkdirSync(join(repo, 'node_modules/fake-pkg'), { recursive: true })
    writeFileSync(join(repo, 'node_modules/fake-pkg/index.js'), 'module.exports = { factor: 10 }\n')
    writeFileSync(join(repo, '.env'), 'SECRET_TOKEN=must-not-copy\n')
    writeFileSync(join(repo, 'lib/app.js'), dirtyEdit)
    writeFileSync(join(repo, 'scratch.tmp'), scratchContent)

    const { send, dispose } = createPluginHarness({
      settings: {},
      focusedId: 'ws-trunk',
      workspaces: [{ id: 'ws-trunk', kind: 'worktree', name: 'local-trunk-node', path: repo, branch: 'trunk', hostId: 'local' }],
      lookup: async id => ({ id, title: 'Fix compute in local trunk', description: 'Multiply n by factor.' })
    })

    try {
      const preview = await send('init_preview', { workspace_id: 'ws-trunk' })
      assert.equal(preview.ok, true)
      assert.equal(preview.detected.stack, 'node')
      assert.equal(preview.detected.base, 'trunk')
      assert.equal(preview.detected.github_repo, null)
      assert.equal(preview.detected.repo_subdir, undefined)
      assert.equal(preview.doctor_preview?.ok, true)

      const written = await send('init_write', { workspace_id: 'ws-trunk', force: false })
      assert.equal(written.ok, true)
      assert.equal(written.written, true)
      assert.equal(written.doctor?.ok, true, `expected doctor.ok === true, got: ${JSON.stringify(written.doctor)}`)
      assert.ok(!JSON.stringify(written).includes(dir))

      const cfgPath = join(repo, '.giraffe/config.yml')
      const scriptPath = join(dir, 'trunk-script.json')
      writeFileSync(scriptPath, JSON.stringify(scriptedFixPayload({
        summary: 'Multiply n by factor from fake-pkg',
        ref: 'lib/app.js:1',
        filePath: 'lib/app.js',
        fixedCode: "const { factor } = require('fake-pkg')\nmodule.exports = { compute: (n) => n * factor }\n",
        testNote: 'Node test suite passes against hydrated fake-pkg'
      })))
      const generatedYaml = readFileSync(cfgPath, 'utf8')
      const setupCmd = [process.execPath, '-e', "require('node:fs').writeFileSync('setup.marker', 'ok')"]
      const updatedYaml = generatedYaml.replace(/^runner:.*$/m, 'runner: scripted') +
        [
          `script: ${JSON.stringify(scriptPath)}`,
          `setup_commands:`,
          `  - ${JSON.stringify(setupCmd)}`,
          ...(process.platform !== 'darwin' ? ['sandbox_checks: false', 'build_sandbox: "off"'] : []),
          ''
        ].join('\n')
      writeFileSync(cfgPath, updatedYaml)

      const rev = await send('review', { issue: 'TRUNK-1', workflow_id: 'default' })
      const started = await send('start', {
        issue: 'TRUNK-1',
        workflow_id: 'default',
        request_id: rev.request_id,
        fingerprint: rev.fingerprint
      })
      assert.equal(started.status, 'accepted')

      // Local-only repo without origin defaults to finish: VERIFY -> local completion status 'verified'.
      const completed = await pollUntil(send, started.run_id, run => run.status === 'verified')
      assert.equal(completed.run.status, 'verified')

      const tree = join(repo, '.giraffe', 'runs', started.run_id, 'worktree')
      assert.equal(existsSync(join(tree, '.env')), false, '.env secret must NEVER be copied into worktree')
      assert.equal(existsSync(join(tree, 'scratch.tmp')), false, 'untracked scratch.tmp must not be copied into worktree')
      assert.equal(existsSync(join(tree, 'node_modules/fake-pkg/index.js')), true, 'gitignored node_modules hydrated into worktree')
      assert.equal(readFileSync(join(tree, 'setup.marker'), 'utf8'), 'ok', 'setup_commands ran in worktree')
      assert.equal(execFileSync('git', ['-C', tree, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' }), '',
        'hydrated worktree has clean git status')

      const allArtifacts = completed.run.nodes.flatMap(n => n.artifacts || [])
      const wtMeta = allArtifacts.find(a => a.family === 'worktree_manifest' && a.status === 'current')
      assert.ok(wtMeta?.artifact_id, 'worktree_manifest artifact recorded')
      const wtArt = await send('artifact', { id: started.run_id, artifact_id: wtMeta.artifact_id })
      assert.equal(wtArt.family, 'worktree_manifest')
      assert.equal(wtArt.content.hydrated?.[0]?.path, 'node_modules')
      assert.equal(wtArt.content.hydrated?.[0]?.mode, process.platform === 'darwin' ? 'clone' : 'symlink')
      assert.equal(wtArt.content.setup_commands?.[0]?.exit_code, 0)

      // Verify artifact Read viewer renders hydrated + setup_commands cleanly without raw dumps.
      const readerText = withFakeDom(({ textOf }) => textOf(readable(wtArt)))
      assert.match(readerText, /Hydrated dependencies/)
      assert.match(readerText, /node_modules/)
      assert.match(readerText, /Setup commands/)
      assert.match(readerText, /Passed/)

      const verifyMeta = allArtifacts.find(a => a.family === 'verification' && a.status === 'current')
      const verifyArt = await send('artifact', { id: started.run_id, artifact_id: verifyMeta.artifact_id })
      assert.equal(verifyArt.content.checks?.[0]?.exit_code, 0, 'real node --test passed against hydrated fake-pkg')

      // Primary checkout uncommitted WIP & untracked scratch.tmp remain 100% untouched byte-for-byte.
      assert.equal(readFileSync(join(repo, 'lib/app.js'), 'utf8'), dirtyEdit)
      assert.equal(readFileSync(join(repo, 'scratch.tmp'), 'utf8'), scratchContent)
    } finally {
      dispose()
    }
  } finally {
    process.env.PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  }
})
