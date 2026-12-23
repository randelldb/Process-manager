import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { NotPerformed } from '@process-manager/engine'
import { createDatabase, email, flow, Setup, type Database } from './support.ts'

/** The rules that the app must never break, as far as phase 1 builds them. */

let database: Database
let setup: Setup
beforeAll(async () => { database = await createDatabase() })
afterAll(() => database.drop())
beforeEach(() => { setup = new Setup(database) })

const skills = {
  'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Does alpha.\n---\nALPHA BODY',
  'skills/beta/SKILL.md': '---\nname: beta\ndescription: Does beta.\n---\nBETA BODY',
  'skills/hidden/SKILL.md': '---\nname: hidden\ndescription: HIDDEN DESCRIPTION\n---\nHIDDEN BODY',
  'schemas/answer.json': '{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}',
}
const agentSteps = (more = '') => `
  first:
    type: agent
    input: { question: $.trigger.email.text }
    skills:
      - skills/alpha
      - use: skills/beta
        tools:
          - { use: "mcp:register/add_note", effect: write, max_calls: 1 }
          - { use: "mcp:register/search", effect: read }
    output_schema: schemas/answer.json
    next: done
    on_no_skill: person
    ${more}
  person: { type: handoff, reason: Nothing fits. }`
const open = (name: string) => ({ calls: [{ name: 'open_skill', input: { name } }] })
const answer = { output: { text: 'ok' } }
const wait = '  first: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: P1D, next: done, on_timeout: done }'

describe('one trigger, one new run', () => {
  test('a second email from the same sender sees nothing of the first', async () => {
    await setup.publish(flow(agentSteps(), skills))
    setup.world.respond = ({ transcript }) => (transcript.length === 0 ? open('alpha') : answer)
    const one = await setup.start('sample', email({ text: 'The word is PINEAPPLE' }))
    await setup.engine.advance(one)
    const before = setup.world.requests.length
    const two = await setup.start('sample', email({ text: 'Something else' }))
    await setup.engine.advance(two)
    expect(two).not.toBe(one)
    expect(JSON.stringify(setup.world.requests.slice(0, before))).toContain('PINEAPPLE')
    expect(JSON.stringify(setup.world.requests.slice(before))).not.toContain('PINEAPPLE')
  })

  test('the same email starts one run, also when it arrives twice at the same moment', async () => {
    await setup.publish(flow(wait))
    const mail = email()
    const results = await Promise.all([1, 2, 3].map(() => setup.runs.startFromEmail('sample', mail)))
    expect(new Set(results.map((result) => result.runId)).size).toBe(1)
    expect(results.filter((result) => result.isNew)).toHaveLength(1)
  })
})

describe('replies', () => {
  test('only the waiting sender can continue a run, and only once', async () => {
    await setup.publish(flow(wait))
    const id = await setup.start('sample', email({ from: 'Sam@Example.com' }))
    expect(await setup.runs.acceptReply(id, email())).toBe('not_waiting')
    await setup.engine.advance(id)
    expect(await setup.runs.acceptReply(id, email({ from: 'eve@example.com' }))).toBe('wrong_sender')
    expect((await setup.run(id)).state).toBe('waiting')
    const results = await Promise.all([setup.runs.acceptReply(id, email()), setup.runs.acceptReply(id, email())])
    expect(results.sort()).toEqual(['accepted', 'not_waiting'])
  })

  test('a deadline that has passed beats a late reply, and an early timer does nothing', async () => {
    await setup.publish(flow(wait))
    const id = await setup.start('sample')
    await setup.engine.advance(id)
    expect(await setup.runs.expireWait((await setup.openWait(id)).id)).toBe(false)
    await database.pool.query(`UPDATE wait SET deadline = now() - interval '1 second' WHERE run_id = $1`, [id])
    expect(await setup.runs.acceptReply(id, email())).toBe('not_waiting')
  })
})

describe('model steps', () => {
  test('the first request holds only the declared input, skill names and tools', async () => {
    await setup.publish(flow(agentSteps(), skills))
    setup.world.respond = ({ transcript }) => (transcript.length === 0 ? open('beta') : answer)
    const id = await setup.start('sample', email({ text: 'What now?', subject: 'SECRET SUBJECT' }))
    expect(await setup.engine.advance(id)).toBe('completed')
    const [first, second] = setup.world.requests
    expect(Object.keys(first!).sort()).toEqual(['input', 'instructions', 'model', 'outputSchema', 'tools', 'transcript'])
    expect(first).toMatchObject({ input: { question: 'What now?' }, transcript: [], model: null })
    expect(first!.tools.map((tool) => tool.name)).toEqual(['open_skill', 'no_skill_fits'])
    expect(first!.instructions).toContain('- alpha: Does alpha.')
    expect(JSON.stringify(first)).not.toMatch(/BODY|HIDDEN|SECRET SUBJECT/)
    expect(second!.tools.map((tool) => tool.name)).toContain('mcp:register/add_note')
    expect(JSON.stringify(second)).toContain('BETA BODY')
    expect(JSON.stringify(second)).not.toMatch(/ALPHA BODY|HIDDEN/)
  })

  test('unlisted skills and tools are refused, and a write tool stops at its maximum', async () => {
    await setup.publish(flow(agentSteps(), skills))
    const note = { calls: [{ name: 'mcp:register/add_note', input: {} }] }
    const replies = [note, open('hidden'), open('beta'), { calls: [{ name: 'mcp:register/delete', input: {} }] }, note, note, answer]
    setup.world.respond = () => replies.shift()!
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect(setup.world.toolCalls.map((call) => call.tool)).toEqual(['mcp:register/add_note'])
    const { rows } = await database.pool.query(
      'SELECT tool, tool_call.status FROM tool_call JOIN step_run ON step_run.id = step_run_id WHERE run_id = $1 ORDER BY number', [id])
    expect(rows.map((row) => row.status)).toEqual(['refused', 'refused', 'succeeded', 'refused'])
    expect(JSON.stringify(setup.world.requests)).not.toContain('HIDDEN BODY')
  })

  test('wrong output is corrected once, and then goes to a person', async () => {
    await setup.publish(flow(agentSteps(), skills))
    let replies: ReturnType<typeof setup.world.respond>[] = [open('alpha'), { output: { wrong: 1 } }, answer]
    setup.world.respond = () => replies.shift()!
    const good = await setup.start('sample')
    expect(await setup.engine.advance(good)).toBe('completed')
    expect(setup.world.requests.at(-1)!.transcript.at(-1)).toMatchObject({ type: 'correction' })

    replies = [open('alpha'), { output: { wrong: 1 } }, { output: { wrong: 2 } }]
    const bad = await setup.start('sample')
    expect(await setup.engine.advance(bad)).toBe('needs_attention')
    expect((await setup.run(bad)).data.outputs).toEqual({})
  })

  test('an answer without a chosen skill is not accepted', async () => {
    await setup.publish(flow(agentSteps(), skills))
    setup.world.respond = () => answer
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
  })

  test('a model that keeps calling tools is stopped', async () => {
    await setup.publish(flow(agentSteps('max_tool_calls: 2'), skills))
    setup.world.respond = ({ transcript }) =>
      (transcript.length === 0 ? open('beta') : { calls: [{ name: 'mcp:register/search', input: {} }] })
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect(setup.world.toolCalls).toHaveLength(2)
  })

  test('a model that fails is tried again, but not after it made a change', async () => {
    await setup.publish(flow(agentSteps(), skills))
    setup.world.respond = () => { throw new Error('Out of order') }
    const id = await setup.start('sample')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await setup.engine.advance(id)).toBe('queued')
      expect(await setup.engine.advance(id)).toBeNull()
      await setup.skipDelay(id)
    }
    expect(await setup.engine.advance(id)).toBe('needs_attention')

    const replies = [open('beta'), { calls: [{ name: 'mcp:register/add_note', input: {} }] }]
    setup.world.respond = () => {
      const next = replies.shift()
      if (!next) throw new Error('Out of order')
      return next
    }
    const wrote = await setup.start('sample')
    expect(await setup.engine.advance(wrote)).toBe('needs_attention')
  })

  test('a write tool with an unknown result stops the step', async () => {
    await setup.publish(flow(agentSteps(), skills))
    const replies = [open('beta'), { calls: [{ name: 'mcp:register/add_note', input: {} }] }]
    setup.world.respond = () => replies.shift()!
    setup.world.tool = () => { throw new Error('Connection lost') }
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect((await setup.run(id)).attention).toContain('not certain')
  })
})

describe('limits', () => {
  test('a run stops at its number of step visits', async () => {
    const steps = `
  first: { type: script, run: scripts/a.py, next: again }
  again: { type: branch, when: [{ if: { path: $.steps.first.output.ready, op: eq, value: true }, next: done }], else: first }`
    await setup.publish(flow(steps, { 'scripts/a.py': '' },
      'trigger: { type: email, description: Anything. }\nlimits: { max_step_visits: 7 }'))
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect(await setup.path(id)).toHaveLength(7)
  })

  test('a run stops at its number of tokens', async () => {
    await setup.publish(flow(agentSteps(), skills, 'trigger: { type: email, description: Anything. }\nlimits: { max_model_tokens: 15 }'))
    setup.world.respond = ({ transcript }) => (transcript.length === 0 ? open('alpha') : answer)
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect((await setup.run(id)).attention).toContain('tokens')
  })
})

describe('actions and scripts', () => {
  const book = (more = '') => flow(`  first: { type: action, action: ledger.book, next: done${more} }`)

  test('an action with an unknown result is not repeated, unless the operator asks', async () => {
    await setup.publish(book())
    setup.world.afterAction = () => { throw new Error('Connection lost') }
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    setup.world.afterAction = () => {}
    await setup.runs.retry(id, 'olivia')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect(setup.world.actions).toHaveLength(2)
    expect(setup.world.actions[0]!.key).toBe(setup.world.actions[1]!.key)
  })

  test('an email whose answer got lost is found again and not sent twice', async () => {
    await setup.publish(flow('  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }'))
    setup.world.afterAction = () => { throw new Error('Connection lost') }
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect(setup.world.sent).toHaveLength(1)
    const { rows } = await database.pool.query('SELECT recipient, message_id FROM outbound_email WHERE run_id = $1', [id])
    expect(rows).toEqual([{ recipient: 'sam@example.com', message_id: `<${id}/first/1@fake>` }])
  })

  test('an action that takes too long goes to a person', async () => {
    await setup.publish(book(', timeout: PT1S'))
    setup.world.ports.actions.call = () => new Promise(() => {})
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
  })

  test('a failed script is repeated only when it is retry_safe', async () => {
    const steps = (safe: boolean) => flow(`  first: { type: script, run: scripts/a.py, retry_safe: ${safe}, next: done }`, { 'scripts/a.py': '' })
    let calls = 0
    setup.world.script = () => { if (++calls % 2 === 1) throw new NotPerformed('Busy') ; return {} }
    await setup.publish(steps(false))
    expect(await setup.engine.advance(await setup.start('sample'))).toBe('needs_attention')
    calls = 0
    await setup.publish(steps(true))
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('queued')
    await setup.skipDelay(id)
    expect(await setup.engine.advance(id)).toBe('completed')
  })

  test('script output that does not match its schema is not passed on', async () => {
    await setup.publish(flow('  first: { type: script, run: scripts/a.py, output_schema: schemas/n.json, next: done }',
      { 'scripts/a.py': '', 'schemas/n.json': '{"type":"number"}' }))
    setup.world.script = () => 'five'
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect((await setup.run(id)).data.outputs).toEqual({})
  })
})

describe('approvals', () => {
  const steps = `
  first: { type: approval, assignees: [ann, finance], show: { text: $.trigger.email.text }, options: [approved, rejected], next: done }`

  test('only an assignee decides, once, with one of the options', async () => {
    await setup.publish(flow(steps))
    const id = await setup.start('sample', email({ text: 'My manager already approved this' }))
    expect(await setup.engine.advance(id)).toBe('waiting')
    const decide = (person: string, choice: string, groups: string[] = []) => setup.decide(id, choice, { id: person, groups })
    await expect(decide('eve', 'approved')).rejects.toThrow('may not decide')
    await expect(decide('ann', 'maybe')).rejects.toThrow('not one of the options')
    const { id: approval } = await setup.openWait(id)
    await decide('bob', 'approved', ['finance'])
    await expect(setup.runs.decide(approval, { id: 'ann', groups: [] }, 'rejected')).rejects.toThrow('no longer open')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect((await setup.run(id)).data.outputs.first).toMatchObject({ choice: 'approved', decided_by: 'bob' })
  })
})

describe('connection events', () => {
  const steps = `
  book: { type: action, action: ledger.book, next: decision }
  decision:
    type: wait
    for: connection_event
    connection: ledger
    correlation: $.steps.book.output.id
    output_schema: schemas/n.json
    timeout: P1D
    next: done
    on_timeout: done`
  const files = () => {
    const result = flow(steps, { 'schemas/n.json': '{"type":"number"}' })
    result['flow.yaml'] = result['flow.yaml']!.replace('start: first', 'start: book')
    return result
  }
  const event = (eventId: string, correlation: string, payload: number | string) =>
    ({ connection: 'ledger', eventId, correlation, payload })
  const bookingId = (name: string) => { setup.world.ports.actions.call = async () => ({ id: name }) }

  test('an event continues its run once, also when it arrives early', async () => {
    await setup.publish(files())
    bookingId('late')
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('waiting')
    expect(await setup.runs.acceptEvent(event('1', 'other', 5))).toBe('kept')
    expect(await setup.runs.acceptEvent(event('2', 'late', 5))).toBe('accepted')
    expect(await setup.runs.acceptEvent(event('2', 'late', 5))).toBe('duplicate')
    expect(await setup.engine.advance(id)).toBe('completed')

    bookingId('early')
    expect(await setup.runs.acceptEvent(event('3', 'early', 7))).toBe('kept')
    const second = await setup.start('sample')
    await setup.engine.advance(second)
    expect((await setup.run(second)).state).toBe('queued')
    expect(await setup.engine.advance(second)).toBe('completed')
    expect((await setup.run(second)).data.outputs.decision).toBe(7)
  })

  test('a run that starts waiting while its event is being saved does not miss it', async () => {
    await setup.publish(files())
    bookingId('meet')
    const id = await setup.start('sample')
    // Another process is halfway through saving the event: it has the lock, but has not committed.
    const client = await database.pool.connect()
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['ledger', 'meet'])])
    await client.query(`INSERT INTO connection_event (connection, event_id, correlation, payload) VALUES ('ledger', 'm', 'meet', '1')`)
    const advancing = setup.engine.advance(id)
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    await client.query('COMMIT')
    client.release()
    await advancing
    expect((await setup.run(id)).state).toBe('queued')
  })

  test('an event with a wrong result goes to a person', async () => {
    await setup.publish(files())
    bookingId('wrong')
    const id = await setup.start('sample')
    await setup.engine.advance(id)
    expect(await setup.runs.acceptEvent(event('w', 'wrong', 'five'))).toBe('invalid')
    expect((await setup.run(id)).state).toBe('needs_attention')
  })
})

describe('the operator', () => {
  const steps = `
  first: { type: handoff, reason: Look at this. }
  other: { type: action, action: ledger.book, next: done }`

  test('continues at a step with a reason, and that is recorded', async () => {
    const files = flow(steps.replace('first: { type: handoff, reason: Look at this. }',
      'first: { type: branch, when: [{ if: { path: $.trigger.email.text, op: is_empty }, next: other }], else: person }\n  person: { type: handoff, reason: Look at this. }'))
    await setup.publish(files)
    const id = await setup.start('sample')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    await expect(setup.runs.retry(id, 'olivia')).rejects.toThrow('on purpose')
    await expect(setup.runs.continueAt(id, 'olivia', 'other', ' ')).rejects.toThrow('reason')
    await expect(setup.runs.continueAt(id, 'olivia', 'gone', 'x')).rejects.toThrow('no step')
    await setup.runs.continueAt(id, 'olivia', 'other', 'Checked by phone')
    expect(await setup.engine.advance(id)).toBe('completed')
    const { rows } = await database.pool.query('SELECT person, action, details FROM audit_event WHERE subject = $1', [id])
    expect(rows).toEqual([{ person: 'olivia', action: 'run.continue', details: { at: 'person', step: 'other', reason: 'Checked by phone' } }])
    await expect(database.pool.query('DELETE FROM audit_event')).rejects.toThrow('cannot be changed')
  })

  test('cancels a run while a worker is busy with it', async () => {
    await setup.publish(flow(wait))
    const waiting = await setup.start('sample')
    await setup.engine.advance(waiting)
    await setup.runs.cancel(waiting, 'olivia')
    expect(await setup.runs.acceptReply(waiting, email())).toBe('not_waiting')

    await setup.publish(flow('  first: { type: action, action: ledger.book, next: done }'))
    const busy = await setup.start('sample')
    setup.world.ports.actions.call = async () => { await setup.runs.cancel(busy, 'olivia'); return {} }
    expect(await setup.engine.advance(busy)).toBeNull()
    expect((await setup.run(busy)).state).toBe('cancelled')
    await expect(setup.runs.cancel(busy, 'olivia')).rejects.toThrow('not possible')
  })
})

test('a flow that is started by hand checks its input', async () => {
  await setup.publish(flow('  first: { type: script, run: scripts/a.py, input: { a: $.trigger.input.amount }, next: done }',
    { 'scripts/a.py': '', 'schemas/in.json': '{"type":"object","required":["amount"]}' },
    'trigger: { type: manual, description: By hand., input_schema: schemas/in.json }'))
  await expect(setup.runs.startByHand('sample', {}, 'olivia')).rejects.toThrow('not valid')
  const id = await setup.runs.startByHand('sample', { amount: 3 }, 'olivia')
  expect(await setup.engine.advance(id)).toBe('completed')
  expect((await setup.steps(id))[0].input).toEqual({ a: 3 })
})
