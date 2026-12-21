import test from 'node:test'
import assert from 'node:assert/strict'
import { formatStack } from '../panel/init-view.mjs'

test('formatStack labels orca_plugin and keeps known labels', () => {
  assert.equal(formatStack('orca_plugin'), 'Orca plugin')
  assert.equal(formatStack('ruby'), 'Ruby')
  assert.equal(formatStack('rails'), 'Ruby on Rails')
  assert.equal(formatStack('node'), 'Node')
  assert.equal(formatStack('python'), 'Python')
  assert.equal(formatStack('go'), 'Go')
})

test('formatStack normalizes unknown keys', () => {
  assert.equal(formatStack('my_custom_stack'), 'My custom stack')
  assert.equal(formatStack('next-app'), 'Next app')
  assert.equal(formatStack('a__b--c'), 'A b c')
})

test('formatStack falls back to Repository', () => {
  for (const v of [undefined, null, '', '   ', '_-_']) assert.equal(formatStack(v), 'Repository')
})

// ---- warnings ----
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { initCard, normalizeWarnings, warningsNode } from '../panel/init-view.mjs'
import { discoverRuby } from '../bridge.mjs'

function withDom(fn) {
  const prev = globalThis.document
  const make = tag => ({
    tag, className: '', dataset: {}, style: {}, attributes: {}, children: [],
    append(...items) { for (const i of items) if (i != null) this.children.push(typeof i === 'string' ? { text: i } : i) },
    setAttribute(k, v) { this.attributes[k] = String(v) }
  })
  globalThis.document = { createElement: make, createElementNS: (_n, t) => make(t) }
  const textOf = n => n.text ?? n.children.map(textOf).join('')
  const walk = (n, acc = []) => { if (n.text === undefined) { acc.push(n); n.children.forEach(c => walk(c, acc)) } return acc }
  try { return fn({ textOf, walk }) } finally { globalThis.document = prev }
}

const detected = { stack: 'orca_plugin', base: 'main', runner: 'claude', checks: [] }
const workspace = { id: 'w1', name: 'repo' }
const cardState = (preview, extra = {}) => ({ unconfiguredWorkspace: workspace, initPreview: { detected, yaml: 'x', ...preview }, ...extra })

test('normalizeWarnings: preview first, fallback, no merge, dedupe, skip blanks', () => {
  assert.deepEqual(normalizeWarnings({ warnings: ['a', 'a', '  ', 5, null, 'b'] }, { initWarnings: ['z'] }).map(w => w.text), ['a', 'b'])
  assert.deepEqual(normalizeWarnings({ warnings: [] }, { initWarnings: ['z'] }).map(w => w.text), ['z'])
  assert.deepEqual(normalizeWarnings({ warnings: [' '] }, { initWarnings: ['z'] }).map(w => w.text), ['z'])
  assert.deepEqual(normalizeWarnings({}, {}), [])
  assert.deepEqual(normalizeWarnings(null, undefined), [])
})

test('normalizeWarnings: structured entries, detail equal to summary dropped, home paths scrubbed', () => {
  const [a, b] = normalizeWarnings({ warnings: [
    { message: 'Same', detail: 'Same', fix: 'Edit /Users/alice/proj/.gitignore' },
    { summary: 'See ~/x/y and /home/bob/z and .giraffe/ in .gitignore', detail: 'C' }
  ] })
  assert.deepEqual(a, { summary: 'Same', fix: 'Edit <local path>' })
  assert.match(b.summary, /^See <local path> and <local path> and \.giraffe\/ in \.gitignore$/)
  assert.equal(b.detail, 'C')
})

test('warningsNode returns null when empty; initCard renders rows via text nodes', () => {
  assert.equal(warningsNode([]), null)
  withDom(({ textOf, walk }) => {
    const html = '<img src=x onerror=alert(1)>'
    const card = initCard(cardState({ warnings: ['.gitignore hides .giraffe/', { summary: html, detail: 'D', fix: 'F' }, ''] }))
    const ul = walk(card).find(n => n.className === 'doctor-checks init-warnings')
    assert.ok(ul)
    assert.equal(ul.children.length, 2)
    assert.ok(ul.children.every(li => li.className === 'doctor-check warn' && li.children[0].tag === 'svg'))
    assert.equal(textOf(ul.children[0]), '.gitignore hides .giraffe/')
    assert.equal(textOf(ul.children[1]), html + 'DF')
    assert.equal(walk(card).filter(n => n.tag === 'img').length, 0)
    assert.match(textOf(card), /Orca plugin/)
  })
})

test('initCard uses state.initWarnings fallback and renders nothing when none', () => {
  withDom(({ textOf, walk }) => {
    const has = c => walk(c).some(n => /init-warnings/.test(n.className))
    assert.ok(has(initCard(cardState({}, { initWarnings: ['hi'] }))))
    assert.ok(!has(initCard(cardState({ warnings: [] }))))
    assert.ok(!has(initCard(cardState({ warnings: [' ', {}] }, { initWarnings: [] }))))
    assert.equal(textOf(initCard(cardState({ warnings: [' '] }))), textOf(initCard(cardState({}))))
  })
})

test('real bundled giraffe init reports orca_plugin and a .gitignore warning', async t => {
  const rubyBin = process.env.GIRAFFE_TEST_RUBY || await discoverRuby()
  if (!rubyBin) return t.skip('Ruby 3.3+ not found (set GIRAFFE_TEST_RUBY or install Ruby)')
  const root = resolve(import.meta.dirname, '..')
  const dir = mkdtempSync(join(tmpdir(), 'giraffe-init-view-'))
  try {
    const G = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false']
    const git = (...a) => execFileSync('git', [...G, '-C', dir, ...a], { stdio: 'pipe' })
    writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ id: 'demo', name: 'Demo' }))
    writeFileSync(join(dir, '.gitignore'), '.giraffe/\n')
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const gems = ['hana', 'json_schemer', 'regexp_parser', 'simpleidn']
    const rubylib = [join(root, 'vendor/giraffe-rb/lib'), ...gems.map(g => join(root, 'vendor/gems', g, 'lib'))].join(':')
    const env = { ...process.env, RUBYLIB: rubylib }
    for (const k of ['BUNDLE_GEMFILE', 'RUBYOPT', 'GEM_HOME', 'GEM_PATH']) delete env[k]
    const out = execFileSync(rubyBin, [join(root, 'vendor/giraffe-rb/bin/giraffe'), 'init', '--dir', dir, '--json'], { env, encoding: 'utf8' })
    const result = JSON.parse(out.slice(out.indexOf('{')))
    assert.equal(result.detected.stack, 'orca_plugin')
    assert.ok(result.warnings.length > 0)
    assert.ok(result.warnings.some(w => /\.gitignore/.test(JSON.stringify(w)) && /\.giraffe\//.test(JSON.stringify(w))))
    withDom(({ textOf }) => {
      const text = textOf(initCard({ unconfiguredWorkspace: workspace, initPreview: { detected: result.detected, yaml: result.yaml || '', warnings: result.warnings } }))
      assert.match(text, /Orca plugin/)
      assert.ok(!text.includes('Orca_plugin'))
      assert.match(text, /\.gitignore/)
      assert.match(text, /\.giraffe\//)
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('initCard: script/img markup stays literal, home paths redacted, non-strings skipped, dups once in order', () => {
  withDom(({ textOf, walk }) => {
    const script = '<script>alert(1)</script>'
    const card = initCard(cardState({ warnings: [
      script, 42, null, {}, [], '   ', '\n',
      'Open /Users/someone/x then /home/someone/x or ~/x; .gitignore stays',
      script,
      { summary: 'Heading', detail: 'Detail text', fix: 'Fix text' }
    ] }))
    const ul = walk(card).find(n => n.className === 'doctor-checks init-warnings')
    assert.equal(ul.children.length, 3)
    assert.equal(textOf(ul.children[0]), script)
    assert.equal(walk(card).filter(n => n.tag === 'script' || n.tag === 'img').length, 0)
    const second = textOf(ul.children[1])
    assert.doesNotMatch(second, /someone|~\/x|\/Users|\/home/)
    assert.match(second, /\.gitignore stays/)
    assert.equal(ul.children[2].children[1].children.length, 3)
    assert.equal(textOf(ul.children[2]), 'HeadingDetail textFix text')
    assert.ok(ul.children.every(li => li.children[0].tag === 'svg'))
  })
})

test('initCard: preview.warnings preferred over state.initWarnings', () => {
  withDom(({ textOf }) => {
    const text = textOf(initCard(cardState({ warnings: ['from preview'] }, { initWarnings: ['from state'] })))
    assert.match(text, /from preview/)
    assert.doesNotMatch(text, /from state/)
  })
})
