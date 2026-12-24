import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerProblem, controllerEnvironment, execute, resumeArguments } from './bridge.mjs'
import { sanitizeInitResult } from './worker.mjs'
import { repositoryOptions } from './panel/forms.mjs'

test('the controller sees the pack search path and no unrelated variables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-bridge-'))
  const cli = join(dir, 'giraffe')
  writeFileSync(cli, '#!/bin/sh\nprintf \'{"packs":"%s","other":"%s"}\' "$GIRAFFE_PACK_PATH" "$GIRAFFE_UNRELATED"\n', { mode: 0o755 })
  Object.assign(process.env, { GIRAFFE_PACK_PATH: '/opt/giraffe/packs', GIRAFFE_UNRELATED: 'private' })
  try {
    for (const action of ['workflows', 'start']) {
      assert.deepEqual(await execute({ giraffePath: cli, configPath: join(dir, 'giraffe.json') }, { action }, []), { packs: '/opt/giraffe/packs', other: '' })
    }
    const bundled = controllerEnvironment('ruby', { action: 'workflows' }, process.env, { bundled: true, libDirs: [] })
    assert.equal(bundled.GIRAFFE_PACK_PATH, '/opt/giraffe/packs')
    assert.equal(bundled.GIRAFFE_UNRELATED, undefined)
  } finally {
    delete process.env.GIRAFFE_PACK_PATH
    delete process.env.GIRAFFE_UNRELATED
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an answer problem keeps the reason and drops host paths; other failures stay generic', () => {
  const shown = answerProblem('unknown scope clause /srv/private/notes.md\n; use scope choose CLAUSE OPTION')
  assert.match(shown || '', /^Unknown scope clause <path>/)
  assert.doesNotMatch(shown, /private|notes|\n/)
  for (const other of ['undefined method `x` for nil', '/srv/private/run.jsonl: permission denied', undefined, { message: 'x' }]) {
    assert.equal(answerProblem(other), null)
  }
})

test('resume passes only the limits it was given', () => {
  const query = { id: 'run-1', request_id: 'r', revision: 4 }
  assert.deepEqual(resumeArguments({ ...query, max_model_calls: 9, max_run_seconds: 60 }, 'c.yml'),
    ['resume', 'run-1', '--config', 'c.yml', '--background', '--request-id', 'r', '--expected-revision', '4', '--max-model-calls', '9', '--max-run-seconds', '60'])
  assert.ok(!resumeArguments({ ...query, extra_turns: 5 }, 'c.yml').some(flag => String(flag).startsWith('--max-')))
})

test('init warnings reach the panel once each, without the repository path', () => {
  const path = '/srv/private/app'
  const raw = { ok: true, config_path: path + '/.giraffe/config.yml', yaml: 'base: main\n', detected: {}, checks: [],
    warnings: ['.gitignore ignores ' + path + '/.giraffe/config.yml', '.gitignore ignores ' + path + '/.giraffe/config.yml', '', null] }
  const result = sanitizeInitResult('init_preview', raw, { id: 'w', name: 'app', path, branch: 'main' })
  assert.equal(result.warnings?.length, 1, JSON.stringify(result))
  assert.match(result.warnings[0], /^\.gitignore ignores /)
  assert.ok(!JSON.stringify(result).includes('/srv/private'))
  assert.ok(!('warnings' in sanitizeInitResult('init_preview', { ...raw, warnings: [] }, { id: 'w', name: 'app', path, branch: 'main' })))
})

test('an unconfigured repository can be set up beside a configured one', () => {
  const options = repositoryOptions({ workspaces: [{ id: 'a', name: 'alpha' }], setupWorkspaces: [{ id: 'b', name: 'beta' }], target: { kind: 'focused', key: 'k' } })
  assert.deepEqual(options.filter(o => o.kind === 'setup').map(o => [o.value, o.label]), [['b', 'Set up beta…']])
})
