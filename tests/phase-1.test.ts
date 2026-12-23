import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { Engine, LeaseLost, type Ports, type RunStore } from '@process-manager/engine'
import { validateFlow } from '@process-manager/flow'
import { catalog, createDatabase, email, example, flow, Setup, type Database } from './support.ts'

/** The checks of phase 1 in the handover plan. */

let database: Database
let setup: Setup
beforeAll(async () => { database = await createDatabase() })
afterAll(() => database.drop())
beforeEach(() => { setup = new Setup(database) })

const complete = { software_name: 'Drawboard', supplier: null, purpose: 'Drawing', number_of_users: 3, missing: [] }
const incomplete = { ...complete, purpose: null, missing: ['purpose'] }

/** Answers the fixed example: the purpose is missing until enough replies have come in. */
function answerFixedFlow({ world }: Setup, repliesNeeded: number, status: string): void {
  world.respond = ({ input }) =>
    ({ output: (input as { replies: unknown[] }).replies.length < repliesNeeded ? incomplete : complete })
  world.script = () => ({ status })
}

describe('1. Both example flows run to each of their outcomes', () => {
  test('box of skills: answered', async () => {
    await setup.publish(await example('software-approval-box'))
    setup.world.script = (path) => ({ supplier: path })
    setup.world.respond = ({ transcript }) => [
      { calls: [{ name: 'open_skill', input: { name: 'new-software' } }] },
      { calls: [{ name: 'script:new-software/find_supplier.py', input: { software: 'Drawboard' } }] },
      { output: { text: 'We received your request.' } },
    ][transcript.filter((item) => item.type === 'calls').length]!
    const id = await setup.start('software-approval-box')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect((await setup.run(id)).outcome).toBe('answered')
    expect((await setup.steps(id))[0]).toMatchObject({ skills: ['new-software'], model: 'fake/model', tokens: 30 })
    expect(setup.world.sent).toMatchObject([{ to: 'sam@example.com', subject: 'Re: Question', body: 'We received your request.\n' }])
  })

  test('box of skills: no skill fits', async () => {
    await setup.publish(await example('software-approval-box'))
    setup.world.respond = () => ({ calls: [{ name: 'no_skill_fits', input: { reason: 'About a chair' } }] })
    const id = await setup.start('software-approval-box')
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect(await setup.path(id)).toEqual(['handle_request', 'hand_to_operator'])
    expect(setup.world.sent).toEqual([])
  })

  test('fixed flow: already approved', async () => {
    await setup.publish(await example('software-approval'))
    answerFixedFlow(setup, 0, 'approved')
    const id = await setup.start('software-approval')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect((await setup.run(id)).outcome).toBe('already_approved')
  })

  test('fixed flow: decided, after one question', async () => {
    await setup.publish(await example('software-approval'))
    answerFixedFlow(setup, 1, 'unknown')
    const id = await setup.start('software-approval')
    expect(await setup.engine.advance(id)).toBe('waiting')
    expect(await setup.runs.acceptReply(id, email())).toBe('accepted')
    expect(await setup.engine.advance(id)).toBe('waiting')
    await setup.decide(id, 'rejected')
    expect(await setup.engine.advance(id)).toBe('completed')
    expect((await setup.run(id)).outcome).toBe('decided')
    expect(setup.world.sent.map((mail) => mail.body)).toEqual([
      expect.stringContaining('details: purpose.'), expect.stringContaining('rejected')])
  })

  test('fixed flow: no answer', async () => {
    await setup.publish(await example('software-approval'))
    answerFixedFlow(setup, 1, 'unknown')
    const id = await setup.start('software-approval')
    await setup.engine.advance(id)
    await setup.timeOut(id)
    expect(await setup.engine.advance(id)).toBe('completed')
    expect((await setup.run(id)).outcome).toBe('no_answer')
  })

  test('fixed flow: to the operator after two questions', async () => {
    await setup.publish(await example('software-approval'))
    answerFixedFlow(setup, 9, 'unknown')
    const id = await setup.start('software-approval')
    for (let question = 0; question < 2; question += 1) {
      expect(await setup.engine.advance(id)).toBe('waiting')
      await setup.runs.acceptReply(id, email())
    }
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect(setup.world.sent).toHaveLength(2)
  })

  test('fixed flow: to the operator when nobody decides', async () => {
    await setup.publish(await example('software-approval'))
    answerFixedFlow(setup, 0, 'unknown')
    const id = await setup.start('software-approval')
    expect(await setup.engine.advance(id)).toBe('waiting')
    await setup.timeOut(id)
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect((await setup.run(id)).attention).toBe('The flow could not finish by itself.')
  })
})

describe('2. The core knows no process', () => {
  test('a new database has no flows', async () => {
    const empty = await createDatabase()
    expect((await empty.pool.query('SELECT * FROM flow')).rows).toEqual([])
    await empty.drop()
  })

  test('the code of the core does not mention an example', async () => {
    const root = new URL('..', import.meta.url).pathname
    const words = new Set(['valtimo', 'software', 'catalogue'])
    for (const name of await readdir(join(root, 'examples'))) {
      const { flow: found } = validateFlow(await example(name), catalog) as { flow: { definition: { key: string }; skills: object } }
      for (const word of [found.definition.key, ...Object.keys(found.skills)]) words.add(word)
    }
    const pattern = new RegExp([...words].map((word) => word.replaceAll('-', '[-_ ]?')).join('|'), 'i')
    let searched = 0
    for (const folder of ['packages', 'apps']) {
      for (const file of await readdir(join(root, folder), { recursive: true, withFileTypes: true })) {
        const path = join(file.parentPath, file.name)
        if (!file.isFile() || path.includes('node_modules')) continue
        searched += 1
        expect(pattern.exec(await readFile(path, 'utf8'))?.[0], path).toBeUndefined()
      }
    }
    expect(searched).toBeGreaterThan(20)
  })
})

describe('3. A worker that stops at any moment repeats nothing', () => {
  class Crash extends Error {}

  /** Stops the worker at one exact moment: just before or just after a call to the database or the outside world. */
  function crashing(store: RunStore, ports: Ports, crashAt: number) {
    let moment = 0
    let dead = false
    const pass = () => {
      if (dead || moment++ === crashAt) {
        dead = true
        throw new Crash()
      }
    }
    const wrap = <T extends object>(target: T): T => new Proxy(target, {
      get(object, name) {
        const member = Reflect.get(object, name, object)
        if (typeof member !== 'function') return member
        return async (...args: unknown[]) => {
          pass()
          const result = await member.apply(object, args)
          pass()
          return result
        }
      },
    })
    const wrapped = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, wrap(port)])) as unknown as Ports
    return { engine: new Engine(wrap(store), wrapped), crashed: () => dead }
  }

  test.each([
    ['software-approval', 1],
    ['software-approval-box', 0],
  ])('%s', async (key, replies) => {
    await setup.publish(await example(key))
    let crashes = 0
    for (let crashAt = 0; ; crashAt += 1) {
      const current = new Setup(database)
      if (key === 'software-approval') answerFixedFlow(current, 1, 'unknown')
      else {
        current.world.respond = ({ transcript }) => transcript.length === 0
          ? { calls: [{ name: 'open_skill', input: { name: 'renewal' } }] } : { output: { text: 'Noted.' } }
      }
      const { engine, crashed } = crashing(current.runs, current.world.ports, crashAt)
      const id = await current.start(key)

      const advance = async () => {
        if (!crashed()) {
          const state = await engine.advance(id).catch((error: unknown) => {
            if (!(error instanceof Crash)) throw error
          })
          if (!crashed()) return state
          await database.pool.query(`UPDATE run SET lease_until = now() - interval '1 second' WHERE id = $1`, [id])
        }
        await current.engine.advance(id)
        return (await current.run(id)).state
      }
      let state = await advance()
      for (let reply = 0; reply < replies; reply += 1) {
        expect(state, `crash ${crashAt}`).toBe('waiting')
        await current.runs.acceptReply(id, email())
        state = await advance()
      }
      if (key === 'software-approval') {
        expect(state, `crash ${crashAt}`).toBe('waiting')
        await current.decide(id, 'approved')
        state = await advance()
      }
      expect(state, `crash ${crashAt}`).toBe('completed')
      expect(current.world.sent, `crash ${crashAt}`).toHaveLength(key === 'software-approval' ? 2 : 1)
      expect(new Set(current.world.sent.map((mail) => mail.key)).size).toBe(current.world.sent.length)
      if (!crashed()) break
      crashes += 1
    }
    expect(crashes).toBeGreaterThan(15)
  })

  test('an action that nobody can look up goes to a person instead of being repeated', async () => {
    await setup.publish(flow('  first: { type: action, action: ledger.book, next: done }'))
    const id = await setup.start('sample')
    // Moments: claim (2), begin (2), then before and after the action.
    const { engine } = crashing(setup.runs, setup.world.ports, 5)
    await expect(engine.advance(id)).rejects.toThrow(Crash)
    expect(setup.world.actions).toHaveLength(1)
    await database.pool.query(`UPDATE run SET lease_until = now() - interval '1 second' WHERE id = $1`, [id])
    expect(await setup.engine.advance(id)).toBe('needs_attention')
    expect(setup.world.actions).toHaveLength(1)
  })

  test('a worker that lost its lease can no longer save anything', async () => {
    await setup.publish(flow('  first: { type: action, action: ledger.book, next: done }'))
    const id = await setup.start('sample')
    const old = (await setup.runs.claim(id))!
    expect(await setup.runs.claim(id)).toBeNull()
    await database.pool.query(`UPDATE run SET lease_until = now() - interval '1 second' WHERE id = $1`, [id])
    expect(await setup.runs.claim(id)).not.toBeNull()
    await expect(setup.runs.commit(old, { data: old.data, state: 'completed' })).rejects.toThrow(LeaseLost)
    await expect(setup.runs.renew(old)).rejects.toThrow(LeaseLost)
  })
})

describe('4. A wrong flow cannot be published', () => {
  const script = '{ type: script, run: scripts/a.py, next: '
  test.each([
    ['an unreachable step', `  first: ${script}done }\n  lost: ${script}done }`, 'can never be reached'],
    ['a missing file', '  first: { type: script, run: scripts/gone.py, next: done }', 'does not exist'],
    ['an endless loop', `  first: { type: branch, when: [{ if: { path: $.trigger.email.text, op: is_empty }, next: done }], else: a }\n`
      + `  a: ${script}b }\n  b: ${script}a }`, 'endless loop'],
  ])('%s', async (_name, steps, message) => {
    const result = await setup.flows.publish({ ...flow(steps, { 'scripts/a.py': '' }) }, 'olivia', catalog)
    expect(result).toMatchObject({ ok: false, problems: expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining(message) })]) })
  })

  test('a flow whose own test fails', async () => {
    const files = await example('software-approval')
    files['tests/decided.yaml'] = files['tests/decided.yaml']!.replace('outcome: decided', 'outcome: other')
    expect(await setup.flows.publish(files, 'olivia', catalog)).toMatchObject({
      ok: false, problems: [{ message: expect.stringContaining('Expected outcome other') }] })
  })

  test('nobody can publish without a name', async () => {
    await expect(setup.flows.publish(await example('software-approval-box'), ' ', catalog)).rejects.toThrow('name of the person')
  })
})

describe('5. A run keeps its version', () => {
  test('version 2 does not change a waiting version 1 run', async () => {
    const steps = (outcome: string) => `
  first: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: P1D, next: ${outcome}, on_timeout: done }
  ${outcome}: { type: end, outcome: ${outcome} }`
    const first = await setup.publish(flow(steps('old')))
    const waiting = await setup.start('sample')
    await setup.engine.advance(waiting)
    expect(await setup.publish(flow(steps('new')))).toBe(first + 1)
    const later = await setup.start('sample')
    await setup.engine.advance(later)

    const other = new Setup(database)
    for (const id of [waiting, later]) {
      await other.runs.acceptReply(id, email())
      await other.engine.advance(id)
    }
    expect(await setup.run(waiting)).toMatchObject({ version: first, outcome: 'old' })
    expect(await setup.run(later)).toMatchObject({ version: first + 1, outcome: 'new' })
  })

  test('a published version cannot be changed or deleted', async () => {
    await setup.publish(await example('software-approval-box'))
    await expect(database.pool.query(`UPDATE flow_version SET files = '{}'`)).rejects.toThrow('cannot be changed')
    await expect(database.pool.query('DELETE FROM flow_version')).rejects.toThrow('cannot be changed')
  })
})
