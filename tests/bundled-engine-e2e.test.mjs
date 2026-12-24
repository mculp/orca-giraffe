import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { bundledPaths, discoverRuby } from '../bridge.mjs'
import { projectSummaryView } from '../panel/project-summary.mjs'
import {
  extractRunSelector,
  extractSelectorPayload,
  renderSelectorArtifact,
  selectorRowBadge,
  selectorSummaryPill
} from '../panel/selector-view.mjs'
import { display as displayArtifact } from '../panel/artifact.mjs'
import { browser, inspect } from '../panel/view.mjs'
import { samples } from '../panel/sample.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const PATHS = bundledPaths()
const RUBY_BIN = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
const SELECTOR_SHIM = join(ROOT, 'vendor', 'giraffe-rb', 'bin', 'giraffe-auspecs-selector')

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  delete env.BUNDLE_GEMFILE
  delete env.RUBYOPT
  delete env.GEM_HOME
  delete env.GEM_PATH
  return {
    ...env,
    RUBYLIB: PATHS.libDirs.join(delimiter),
    ...extra
  }
}

function runRuby(script, args = [], extraEnv = {}) {
  return execFileSync(RUBY_BIN, ['-e', script, ...args], {
    cwd: ROOT,
    env: cleanEnv(extraEnv),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024
  })
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const make = tag => ({
    tag: String(tag).toLowerCase(),
    className: '',
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    title: '',
    hidden: false,
    open: false,
    get childNodes() { return this.children },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue
        this.children.push(typeof item === 'object' ? item : { text: String(item) })
      }
    },
    replaceChildren(...items) {
      this.children = []
      this.append(...items)
    },
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return this.attributes[k] ?? null },
    querySelector(sel) {
      return walk(this).find(n => (sel === 'meter' && n.tag === 'meter') || (sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1)))) || null
    }
  })
  const walk = (n, out = []) => {
    if (n && n.text === undefined) {
      out.push(n)
      for (const c of n.children || []) walk(c, out)
    }
    return out
  }
  const textOf = n => (n && n.text !== undefined ? n.text : (n?.children || []).map(textOf).join(''))
  globalThis.document = { createElement: make, createElementNS: (_ns, t) => make(t) }
  globalThis.window = { orca: null }
  try {
    return fn({ walk, textOf, make })
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }
}

test('bundled Project Stack + CostSplit + Workflows::Projection render cleanly in UI', { skip: !RUBY_BIN ? 'Ruby not installed' : false }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'giraffe-e2e-stack-'))
  try {
  const ruby = `
    require "json"
    require "giraffe/cli"
    require "giraffe/cost_split"
    require "giraffe/workflows/library"
    require "giraffe/workflows/projection"

    cfg = {
      "repo" => Dir.pwd,
      "base" => "main",
      "github_repo" => "example/app",
      "runs_dir" => ARGV.fetch(0),
      "store" => "local",
      "checks" => [["true"]]
    }
    preset = Giraffe::Workflows::Library.new(Giraffe::Config.new(Giraffe::Config::DEFAULTS.merge(cfg), omitted: %w[spec_command])).resolve("giraffe-project-stack")
    wf = Giraffe::Workflows::Projection.summary_of(preset, kind: "project")
    cost = Giraffe::CostSplit.totals(
      [
        {"state" => "settled", "charge" => 7.84},
        {"state" => "started", "charge" => 2.0}
      ],
      total: 9.84
    )
    payload = {
      "run_id" => "aaaaaaaa-1111-4111-8111-111111111111",
      "kind" => "project",
      "status" => "running",
      "project_mode" => wf["project_mode"],
      "workflow" => wf,
      "budget_usd" => 25.0,
      "charged_usd" => cost["total_usd"],
      "settled_usd" => cost["settled_usd"],
      "reserved_usd" => cost["reserved_usd"],
      "child_launch_errors" => {
        "DEMO-2" => "failed at /Users/example/secret/worktree <img src=x onerror=alert(1)>"
      },
      "needs_attention" => {"count" => 0, "items" => []},
      "children" => [
        {
          "node" => "DEMO-1", "title" => "Base PR", "child_run_id" => "bbbbbbbb-1111-4111-8111-111111111111",
          "kind" => "issue", "run_state" => "delivered", "pr_base" => "main",
          "pr_url" => "https://github.com/example/app/pull/12", "waiting_on" => nil, "needs_attention" => 0
        },
        {
          "node" => "DEMO-2", "title" => "Stacked PR", "child_run_id" => "cccccccc-1111-4111-8111-111111111111",
          "kind" => "issue", "run_state" => "running", "pr_base" => "main",
          "pr_url" => "javascript:alert(1)", "waiting_on" => nil, "needs_attention" => 0
        }
      ]
    }
    puts JSON.generate(payload)
  `
  const payload = JSON.parse(runRuby(ruby, [tmp]))
  assert.equal(payload.project_mode, 'stack')
  assert.equal(payload.settled_usd, 7.84)
  assert.equal(payload.reserved_usd, 2)
  assert.equal(payload.charged_usd, 9.84)

  withFakeDom(({ walk, textOf }) => {
    const summaryRoot = projectSummaryView(payload)
    assert.ok(summaryRoot, 'expected project summary view for bundled Stack payload')
    const summaryText = textOf(summaryRoot)
    const tags = walk(summaryRoot).map(n => n.tag)
    assert.match(summaryText, /Stack · 2 PRs/)
    assert.match(summaryText, /→ main/)
    assert.match(summaryText, /PR https:\/\/github\.com\/example\/app\/pull\/12/)
    assert.doesNotMatch(summaryText, /javascript:/)
    assert.match(summaryText, /<local path>/)
    assert.doesNotMatch(summaryText, /secret/)
    assert.match(summaryText, /<img src=x onerror=alert\(1\)>/)
    assert.ok(!tags.includes('img') && !tags.includes('script'))

    const inspectedText = textOf(inspect({ run: { ...samples[0], ...payload }, preview: false, tab: 'Workflow' }))
    assert.match(inspectedText, /Stack · 2 PRs/)
    assert.match(inspectedText, /Settled spend\$7\.84 \/ \$25\.00/)
    assert.match(inspectedText, /Reserved \(held\)\$2\.00/)
    assert.doesNotMatch(inspectedText, /\$9\.84/)
  })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('bundled Observer::ToolResults selector payloads (narrowed, truncated >24, fallback) render accurately with zero XSS', { skip: !RUBY_BIN ? 'Ruby not installed' : false }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'giraffe-e2e-selector-'))
  try {
    const ruby = `
      require "digest"
      require "fileutils"
      require "json"
      require "giraffe/observer"
      require "giraffe/observer/tool_results"

      root = ARGV.fetch(0)
      FakeRun = Struct.new(:id, :directory, :state, :workflow)

      def build_case(root, name, outputs:, record_extra: {})
        dir = File.join(root, name)
        blob_dir = File.join(dir, "tool_outputs")
        FileUtils.mkdir_p(blob_dir)
        attempt_id = "att-#{name}"
        raw = JSON.generate(outputs)
        sha = Digest::SHA256.hexdigest(raw)
        rel = File.join("tool_outputs", "#{attempt_id}.json")
        File.write(File.join(dir, rel), raw)
        record = {
          "attempt_id" => attempt_id,
          "status" => "completed",
          "candidate_sha" => "a" * 40,
          "outputs_ref" => rel,
          "outputs_sha256" => sha
        }.merge(record_extra)
        workflow = {
          "nodes" => [
            {"id" => "SELECT", "kind" => "tool", "name" => "Select tests", "tool" => "auspecs", "inputs" => {}}
          ]
        }
        state = {
          "config" => {"workflow_tools" => {"auspecs" => {"role" => "selector"}}},
          "runtime" => {"workflow_progress" => {"SELECT" => record}}
        }
        run = FakeRun.new("11111111-1111-4111-8111-111111111111", dir, state, workflow)
        results = Giraffe::Observer::ToolResults.new(run)
        node = {"id" => "SELECT", "kind" => "tool", "name" => "Select tests", "status" => "completed",
                "dependencies" => [], "artifacts" => [], "attempts" => [], "report" => {"tool" => "auspecs"}}
        annotated = results.annotate([node]).first
        artifact = results.find(attempt_id).response
        {"node" => annotated, "artifact" => artifact}
      end

      narrowed = build_case(root, "narrowed", outputs: {
        "tests" => (1..3).map { |i| {"path" => "test/narrow_#{i}.rb", "reason" => "changed file"} },
        "fallback" => false,
        "reason" => "matched 3 tests"
      })
      truncated = build_case(root, "truncated", outputs: {
        "tests" => (1..30).map { |i| {"path" => "test/trunc_#{i}.rb", "reason" => "dep"} },
        "fallback" => false,
        "reason" => "matched 30 tests"
      })
      fallback = build_case(root, "fallback", outputs: {
        "tests" => [],
        "fallback" => true,
        "reason" => "audit_invalid: missing /Users/example/secret/audit.json <img src=x onerror=alert(1)>"
      }, record_extra: {"reason_code" => "audit_invalid"})

      puts JSON.generate({"narrowed" => narrowed, "truncated" => truncated, "fallback" => fallback})
    `
    const data = JSON.parse(runRuby(ruby, [tmp]))

    withFakeDom(({ walk, textOf, make }) => {
      // Narrowed (3 tests)
      const narrowRun = { ...samples[0], nodes: [...samples[0].nodes, data.narrowed.node] }
      const narrowInfo = extractRunSelector(narrowRun)
      assert.equal(narrowInfo?.kind, 'narrowed')
      assert.equal(narrowInfo?.totalCount, 3)
      assert.equal(textOf(selectorSummaryPill(narrowRun)), 'Selector · 3 testsNarrowed')
      assert.equal(textOf(selectorRowBadge(narrowRun)), '3 tests')

      // Truncated (30 tests, Ruby ArtifactPreview keeps 24 and reports truncated["outputs.tests"] = 30)
      const truncRun = { ...samples[0], nodes: [...samples[0].nodes, data.truncated.node] }
      assert.equal(data.truncated.node.selector.truncated['outputs.tests'], 30)
      const truncInfo = extractRunSelector(truncRun)
      assert.equal(truncInfo?.totalCount, 30)
      assert.equal(truncInfo?.truncated, true)
      assert.equal(truncInfo?.tests.length, 24)
      assert.match(textOf(selectorSummaryPill(truncRun)), /Selector · 30 tests/)
      assert.equal(textOf(selectorRowBadge(truncRun)), '30 tests')
      assert.match(textOf(inspect({ run: truncRun, preview: false, tab: 'Workflow' })), /Selector · 30 tests/)

      const truncArtInfo = extractSelectorPayload(data.truncated.artifact)
      assert.equal(truncArtInfo?.totalCount, 30)
      const renderedArt = make('div')
      for (const child of renderSelectorArtifact(truncArtInfo)) renderedArt.append(child)
      const artText = textOf(renderedArt)
      assert.match(artText, /24 of 30/)
      assert.match(artText, /Showing 24 of 30 selected tests/)

      const readerRoot = make('div')
      displayArtifact(readerRoot, data.truncated.artifact)
      assert.match(textOf(readerRoot), /Selector · 30 tests/)
      assert.match(textOf(readerRoot), /Showing 24 of 30 selected tests/)

      // Fallback (audit_invalid + scrubbed path + XSS kept literal)
      const fbRun = { ...samples[0], nodes: [...samples[0].nodes, data.fallback.node] }
      const fbInfo = extractRunSelector(fbRun)
      assert.equal(fbInfo?.kind, 'fallback')
      assert.equal(fbInfo?.code, 'audit_invalid')
      assert.equal(textOf(selectorRowBadge(fbRun)), 'fallback')
      const fbReader = make('div')
      displayArtifact(fbReader, data.fallback.artifact)
      const fbText = textOf(fbReader)
      const fbTags = walk(fbReader).map(n => n.tag)
      assert.match(fbText, /Fallback · full suite/)
      assert.match(fbText, /audit_invalid/)
      assert.match(fbText, /Auspecs audit file is missing/)
      assert.match(fbText, /<img src=x onerror=alert\(1\)>/)
      assert.doesNotMatch(fbText, /\/Users\/example\/secret/)
      assert.ok(!fbTags.includes('img') && !fbTags.includes('script'))
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('bundled bin/giraffe runs --json feeds browser() with project, parent, cost, selector, and legacy rows', { skip: !RUBY_BIN ? 'Ruby not installed' : false }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'giraffe-e2e-runs-'))
  try {
    const setupRuby = `
      require "digest"
      require "fileutils"
      require "json"
      require "giraffe/cli"
      require "giraffe/config"
      require "giraffe/local_store"
      require "giraffe/run"
      require "giraffe/workflows/library"

      runs_dir = ARGV.fetch(0)
      base_cfg = {
        "repo" => runs_dir,
        "base" => "main",
        "github_repo" => "example/app",
        "runs_dir" => runs_dir,
        "store" => "local",
        "run_budget_usd" => 25.0,
        "checks" => [["true"]],
        "workflow_tools" => {"auspecs" => {"role" => "selector"}}
      }

      def make_run(runs_dir, cfg:, id:, ticket:, created_at:, kind: nil, parent_run_id: nil, status: "running", calls: {}, workflow: nil, progress: {}, extra: {})
        dir = File.join(runs_dir, id)
        FileUtils.mkdir_p(dir, mode: 0o700)
        path = File.join(dir, "run.jsonl")
        run_cfg = workflow ? cfg.merge("workflow_snapshot" => workflow) : cfg
        state = {
          "version" => 1,
          "run_id" => id,
          "session" => "giraffe-#{id}",
          "created_at" => created_at,
          "status" => status,
          "revision" => 1,
          "ticket" => ticket,
          "config" => run_cfg,
          "questions" => [],
          "answers" => {},
          "error" => nil,
          "runtime" => {"calls" => calls, "workflow_progress" => progress}
        }
        state["kind"] = kind if kind
        state["parent_run_id"] = parent_run_id if parent_run_id
        state.merge!(extra)
        store = Giraffe::LocalStore.new(path: path, run_id: id)
        run = Giraffe::Run.new(path, store: store, state: state)
        run.save!
        run.store.event_log.emit(path, run_id: id, session: state["session"],
          payload: {"e" => "run_start", "entry" => "ticket", "ticket" => ticket.fetch("id")})
        run
      end

      def attach_selector(runs_dir, id:, name:, outputs:, workflow:, cfg:, reason_code: nil)
        blob_dir = File.join(runs_dir, id, "tool_outputs")
        FileUtils.mkdir_p(blob_dir)
        attempt_id = "att-#{name}"
        raw = JSON.generate(outputs)
        rel = File.join("tool_outputs", "#{attempt_id}.json")
        File.write(File.join(runs_dir, id, rel), raw)
        sel_node = workflow.fetch("nodes").find { |n| n["id"] == "SELECT" }
        probe_state = {"config" => cfg.merge("workflow_snapshot" => workflow), "runtime" => {"workflow_progress" => {}}}
        subject = Giraffe::Workflows::Progress.new(state: probe_state, graph: {"artifacts" => [], "events" => [], "attempts" => {}}).subject(sel_node)
        rec = {
          "attempt_id" => attempt_id,
          "status" => "completed",
          "subject" => subject,
          "candidate_sha" => "b" * 40,
          "outputs_ref" => rel,
          "outputs_sha256" => Digest::SHA256.hexdigest(raw)
        }
        rec["reason_code"] = reason_code if reason_code
        rec
      end

      stack_id = "10000000-0000-4000-8000-000000000001"
      child1_id = "10000000-0000-4000-8000-000000000002"
      child2_id = "10000000-0000-4000-8000-000000000003"
      proto_id = "20000000-0000-4000-8000-000000000001"
      proto_child_id = "20000000-0000-4000-8000-000000000002"
      legacy_id = "30000000-0000-4000-8000-000000000001"

      lib = Giraffe::Workflows::Library.new(Giraffe::Config.new(Giraffe::Config::DEFAULTS.merge(base_cfg.except("workflow_tools")), omitted: %w[spec_command]))
      stack_wf = lib.resolve("giraffe-project-stack")
      proto_wf = lib.resolve("giraffe-project-prototype")
      base_wf = lib.resolve("default")
      sel_wf = base_wf.merge(
        "id" => "with-selector",
        "name" => "With Selector",
        "steps" => ["TRIAGE", "INVESTIGATE", "PLAN", "SELECT", "BUILD", "VALIDATE", "VERIFY", "PUBLISH"],
        "dependencies" => base_wf["dependencies"].merge("SELECT" => ["PLAN"], "BUILD" => ["SELECT"]),
        "nodes" => [{"id" => "SELECT", "kind" => "tool", "name" => "Select tests", "tool" => "auspecs", "before" => "BUILD", "after" => [], "inputs" => {}}]
      )

      make_run(runs_dir, cfg: base_cfg, id: stack_id,
        ticket: {"id" => "PROJ-1", "title" => "Checkout stack"},
        created_at: "2026-12-22T18:05:00Z", kind: "project", status: "running",
        workflow: stack_wf,
        calls: {"c1" => {"state" => "settled", "charge" => 7.84}, "c2" => {"state" => "started", "charge" => 2.0}},
        extra: {
          "project_plan" => {"nodes" => [{"id" => "DEMO-1", "kind" => "issue"}, {"id" => "DEMO-2", "kind" => "issue"}], "edges" => []},
          "children" => {"DEMO-1" => {"child_run_id" => child1_id}, "DEMO-2" => {"child_run_id" => child2_id}},
          "child_launch_errors" => {"DEMO-2" => "launch failed"}
        }
      )

      sel_rec = attach_selector(runs_dir, id: child1_id, name: "sel13", outputs: {
        "tests" => (1..13).map { |i| {"path" => "test/s_#{i}.rb", "reason" => "match"} },
        "fallback" => false,
        "reason" => "narrowed"
      }, workflow: sel_wf, cfg: base_cfg)
      make_run(runs_dir, cfg: base_cfg, id: child1_id,
        ticket: {"id" => "DEMO-1", "title" => "First stack PR"},
        created_at: "2026-12-22T18:04:00Z", kind: "issue", parent_run_id: stack_id, status: "delivered",
        workflow: sel_wf,
        progress: {"SELECT" => sel_rec},
        calls: {"c1" => {"state" => "settled", "charge" => 0.85}}
      )

      fb_rec = attach_selector(runs_dir, id: child2_id, name: "selfb", outputs: {
        "tests" => [],
        "fallback" => true,
        "reason" => "audit_invalid: missing file"
      }, workflow: sel_wf, cfg: base_cfg, reason_code: "audit_invalid")
      make_run(runs_dir, cfg: base_cfg, id: child2_id,
        ticket: {"id" => "DEMO-2", "title" => "Fallback stack PR"},
        created_at: "2026-12-22T18:03:00Z", kind: "issue", parent_run_id: stack_id, status: "running",
        workflow: sel_wf,
        progress: {"SELECT" => fb_rec}
      )

      make_run(runs_dir, cfg: base_cfg, id: proto_id,
        ticket: {"id" => "PROJ-2", "title" => "Single PR prototype"},
        created_at: "2026-12-22T18:02:00Z", kind: "project", status: "delivered",
        workflow: proto_wf,
        extra: {
          "project_plan" => {"nodes" => [{"id" => "project", "kind" => "issue"}], "edges" => []},
          "children" => {"project" => {"child_run_id" => proto_child_id}}
        }
      )
      make_run(runs_dir, cfg: base_cfg, id: proto_child_id,
        ticket: {"id" => "PROTO-1", "title" => "All tickets"},
        created_at: "2026-12-22T18:01:00Z", kind: "issue", parent_run_id: proto_id, status: "delivered"
      )
      make_run(runs_dir, cfg: base_cfg, id: legacy_id,
        ticket: {"id" => "LEG-1", "title" => "Legacy run"},
        created_at: "2026-12-22T18:00:00Z", status: "delivered"
      )
    `
    runRuby(setupRuby, [tmp])

    const cliOut = execFileSync(RUBY_BIN, [PATHS.cli, 'runs', '--runs-dir', tmp, '--json'], {
      cwd: ROOT,
      env: cleanEnv(),
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024
    })
    const parsed = JSON.parse(cliOut)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.runs.length, 6)

    const byId = Object.fromEntries(parsed.runs.map(r => [r.ticket.id, r]))
    assert.equal(byId['PROJ-1'].kind, 'project')
    assert.equal(byId['PROJ-1'].project_mode, 'stack')
    assert.equal(byId['PROJ-1'].child_count, 2)
    assert.equal(byId['PROJ-1'].delivered_count, 1)
    assert.equal(byId['PROJ-1'].child_launch_error_count, 1)
    assert.equal(byId['PROJ-1'].settled_usd, 7.84)
    assert.equal(byId['PROJ-1'].reserved_usd, 2)
    assert.deepEqual(byId['DEMO-1'].selector, { test_count: 13, fallback: false })
    assert.deepEqual(byId['DEMO-2'].selector, { test_count: 0, fallback: true, reason_code: 'audit_invalid' })
    assert.equal(byId['PROJ-2'].project_mode, 'prototype')
    assert.equal(byId['PROJ-2'].child_count, 1)
    assert.equal(byId['PROJ-2'].delivered_count, 1)

    withFakeDom(({ walk, textOf }) => {
      const list = browser({ preview: false, setup: false, rows: parsed.runs })
      const rowNodes = walk(list).filter(n => n.className.split(/\s+/).includes('run-row'))
      assert.equal(rowNodes.length, 6)
      const byTicket = Object.fromEntries(rowNodes.map(node => [textOf(node.querySelector('.ticket')), textOf(node)]))

      assert.match(byTicket['PROJ-1'], /Stack · 1\/2/)
      assert.match(byTicket['PROJ-1'], /1 error/)
      assert.match(byTicket['PROJ-1'], /\$7\.84 \(\+\$2\.00 held\)/)
      assert.doesNotMatch(byTicket['PROJ-1'], /\$9\.84/)

      assert.match(byTicket['DEMO-1'], /13 tests/)
      assert.match(byTicket['DEMO-1'], /child of 10000000/)
      assert.match(byTicket['DEMO-1'], /\$0\.85/)

      assert.match(byTicket['DEMO-2'], /fallback/)
      assert.match(byTicket['DEMO-2'], /child of 10000000/)

      assert.match(byTicket['PROJ-2'], /Prototype · 1\/1/)
      assert.doesNotMatch(byTicket['PROJ-2'], /error/)

      assert.equal(byId['LEG-1'].kind, undefined)
      assert.equal(byId['LEG-1'].parent_run_id, undefined)
      assert.equal(byId['LEG-1'].selector, undefined)
      assert.equal(byId['LEG-1'].settled_usd, 0)
      assert.equal(byId['LEG-1'].reserved_usd, 0)
      assert.match(byTicket['LEG-1'], /\$0\.00/)
      assert.doesNotMatch(byTicket['LEG-1'], /Stack|Prototype|child of|tests|fallback|held/)
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('bundled bin/giraffe-auspecs-selector --help exits 0 under clean RUBYLIB', { skip: !RUBY_BIN ? 'Ruby not installed' : false }, () => {
  chmodSync(SELECTOR_SHIM, 0o755)
  const env = { ...process.env }
  delete env.BUNDLE_GEMFILE
  delete env.RUBYOPT
  delete env.GEM_HOME
  delete env.GEM_PATH
  delete env.RUBYLIB
  env.GIRAFFE_RUBY = RUBY_BIN
  env.GIRAFFE_RUBYLIB = PATHS.libDirs.join(delimiter)

  const out = execFileSync(SELECTOR_SHIM, ['--help'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 15_000
  })
  assert.match(out, /usage/i)
})
