// Decisions on a live run against the bundled engine: answers it cannot use, and run limits raised on resume.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { base, harness, options, repository, scratch, yaml } from './fixtures/worker_harness.mjs'

const register = {
  why: 'People need the requested greeting.',
  actors: [{ id: 'actor:user', situation: 'A person reading a greeting.' }],
  positive_postconditions: [{ id: 'outcome:greeting', statement: 'Show the requested greeting.' }],
  negative_face: [{ id: 'constraint:input', statement: 'Keep inputs readable.' }],
  declared_gaps: []
}

async function started(t, { config = {}, script }) {
  const dir = scratch(t)
  const app = repository(dir, 'app', { '.gitignore': '.giraffe/\n',
    '.giraffe/config.yml': yaml({ ...base, runner: 'scripted', script: 'script.json', ...config }), '.giraffe/script.json': JSON.stringify(script) })
  const { send, dispose } = harness({ workspaces: [app.workspace] })
  t.after(dispose)
  const review = await send('review', { issue: 'DEMO-1' })
  assert.equal(review.error, undefined, JSON.stringify(review))
  const { run_id } = await send('start', { issue: 'DEMO-1', request_id: review.request_id, fingerprint: review.fingerprint })
  const until = async (ready, what) => {
    let run
    for (let i = 0; i < 150; i++) {
      run = (await send('observe', { id: run_id })).run
      if (run && ready(run)) return run
      if (run?.error) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail(what + ': ' + run?.status + ' ' + run?.error + ' ' + run?.actions)
  }
  return { dir, app, send, run_id, until }
}

test('an answer the engine cannot use says why, and a corrected answer goes through', options, async t => {
  const { dir, send, run_id, until } = await started(t, {
    config: { workflow: { settings: { INVESTIGATE: { enabled: true } } } },
    script: { triage: [{ questions: [], summary: 'Greeting', ui: false, bug: false, outcome_register: register }],
      investigate: [{ questions: ['Which greeting?'] }, { questions: ['Which language?'] }] }
  })
  const waiting = await until(run => run.actions?.includes('answer'), 'waiting for answers')
  const [question] = waiting.questions
  const answer = (text, revision = waiting.revision) => send('answer', { id: run_id, revision, request_id: randomUUID(), question_id: question.id, answer: text })
  const wrong = await answer('scope waive outcome:farewell -- not needed')
  assert.equal(wrong.code, 'invalid')
  assert.match(wrong.error, /^Unknown scope clause outcome:farewell; .*Scope clauses: outcome:greeting, constraint:input\.$/)
  const shape = await answer('scope choose ' + dir + '/notes.md')
  assert.equal(shape.error, 'Use scope choose CLAUSE OPTION or scope waive CLAUSE -- REASON on its own line.')
  const path = await answer('scope waive ' + dir + '/notes.md -- later')
  assert.ok(path.code === 'invalid' && !path.error.includes(dir), JSON.stringify(path))
  const fixed = await answer('scope waive outcome:greeting -- a later ticket covers it')
  assert.equal(fixed.status, 'accepted', JSON.stringify(fixed))
})

test('a resume can raise the run limits, and the engine records them', options, async t => {
  const { app, send, run_id, until } = await started(t, {
    config: { max_model_calls: 1 },
    script: { triage: [{ questions: [], summary: 'Greeting', ui: false, bug: false, outcome_register: register }], plan: [{ questions: ['Which greeting?'] }] }
  })
  const paused = await until(run => run.actions?.includes('resume'), 'paused at the model call limit')
  const request = { id: run_id, revision: paused.revision, request_id: randomUUID(), max_model_calls: 9, max_build_attempts: 8, max_run_seconds: 9000 }
  for (const bad of [{ max_model_calls: 0 }, { max_model_calls: 501 }, { max_build_attempts: 21 }, { max_run_seconds: 1.5 }, { max_run_seconds: '60' }]) {
    await assert.rejects(send('resume', { ...request, ...bad }), /Invalid run limit/)
  }
  const accepted = await send('resume', request)
  assert.deepEqual(accepted, { status: 'accepted', run_id, request_id: request.request_id }, JSON.stringify(accepted))
  await until(run => run.actions?.includes('answer'), 'continues past the old limit')
  const folder = join(app.root, '.giraffe/runs')
  const state = readdirSync(folder, { recursive: true }).find(name => name.includes(run_id) && name.endsWith('run.state.jsonl'))
  // Rows are snapshots or deltas, so look for the recorded values rather than one row's shape.
  const recorded = readFileSync(join(folder, state), 'utf8')
  for (const [key, value] of [['max_model_calls', 9], ['max_build_attempts', 8], ['max_run_seconds', 9000]]) {
    assert.match(recorded, new RegExp('"' + key + '":' + value + '\\b'), key)
  }
  assert.deepEqual(await send('resume', request), accepted, 'a repeated request is the same request')
  const waiting = (await send('observe', { id: run_id })).run
  const late = await send('resume', { ...request, request_id: randomUUID(), revision: waiting.revision })
  assert.equal(late.code, 'unavailable', 'a run that needs an answer cannot be resumed around it')
})
