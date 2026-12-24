// A worker mounted on stand-ins for Orca's host, settings and panels. The engine behind it is the bundled one.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as worker from '../../worker.mjs'
import { discoverRuby } from '../../bridge.mjs'

export const ruby = await discoverRuby()
export const options = { skip: ruby ? false : 'Ruby 3.3+ not installed' }
export const base = { github_repo: 'example/app', base: 'main', store: 'local', checks: [['true']], spec_command: ['ruby', '{spec}'] }

export function harness({ workspaces, focus = workspaces[0]?.id, settings = {} }) {
  const handlers = new Map()
  const view = { focus }
  const dispose = worker.register({
    settings: { get: async () => ({ ...settings }), onDidChange: () => ({ dispose() {} }) },
    host: {
      call: async method => method === 'workspace.list' ? { workspaces, truncated: false } :
        { workspaceId: view.focus, displayName: '', branch: '', terminals: [] }
    },
    panels: { handle: (name, fn) => handlers.set(name, fn) }
  }, async id => ({ id, title: 'Show a greeting', description: 'Hello.' }))
  return { view, dispose, send: (action, input = {}) => handlers.get('runs.' + action)(input, { signal: new AbortController().signal }) }
}

export function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'giraffe-studio-e2e-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

export function repository(dir, name, files = {}) {
  const root = join(dir, name)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
  execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'ignore' })
  write(root, files)
  git('add', '-A', '-f')
  git('commit', '-q', '--allow-empty', '-m', 'base')
  git('remote', 'add', 'origin', 'https://github.com/example/' + name + '.git')
  return { root, workspace: { id: 'ws-' + name, kind: 'worktree', name, path: root, branch: 'main', hostId: 'local' } }
}

export function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
    if (path.endsWith('.sh')) chmodSync(join(root, path), 0o755)
  }
}

// One top-level key per line, each value in flow style: YAML that a person could have written.
export const yaml = data => Object.entries(data).map(([key, value]) => key + ': ' + JSON.stringify(value) + '\n').join('')
