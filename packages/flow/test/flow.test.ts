import { describe, expect, test } from 'vitest'
import {
  checkSchema, emptyCatalog, parseDuration, renderTemplate, resolveValue, toJson, validateFlow, type FlowFiles,
} from '../src/index.ts'

function problems(steps: string, files: FlowFiles = {}, head = 'trigger: { type: email, description: Anything. }'): string {
  const result = validateFlow({
    'flow.yaml': `key: sample\nname: Sample\n${head}\nstart: first\nsteps:\n${steps}`,
    'schemas/item.json': '{"type":"object","properties":{"name":{"type":"string"}},"additionalProperties":false}',
    'scripts/read.py': '',
    'skills/reading/SKILL.md': '---\nname: reading\ndescription: Reads.\n---\nRead it.',
    'templates/hello.md': 'Hello',
    ...files,
  }, emptyCatalog)
  return result.ok ? '' : result.problems.map((problem) => `${problem.at}: ${problem.message}`).join('\n')
}

const script = (name: string, next: string, more = '') => `  ${name}: { type: script, run: scripts/read.py, next: ${next}${more} }\n`
const agent = (more: string) =>
  `  first: { type: agent, input: {}, skills: [skills/reading], output_schema: schemas/item.json, next: done, ${more} }\n${END}`
const END = '  done: { type: end, outcome: done }\n'
const PERSON = '  person: { type: handoff, reason: Help. }\n'

describe('validation', () => {
  test('accepts a correct flow and fills in the limits', () => {
    expect(problems(script('first', 'done') + END)).toBe('')
  })

  test.each([
    ['a step that cannot be reached', script('first', 'done') + script('lost', 'done') + END, 'steps.lost: can never be reached'],
    ['an endless loop', script('first', 'second') + script('second', 'first'), 'steps.first: is in an endless loop'],
    ['a next step that does not exist', script('first', 'nowhere') + END, 'names the step "nowhere"'],
    ['a missing script', '  first: { type: script, run: scripts/gone.py, next: done }\n' + END, 'names the script "scripts/gone.py"'],
    ['a script outside the package', '  first: { type: script, run: scripts/../../x.py, next: done }\n' + END, 'which does not exist'],
    ['a missing schema', script('first', 'done', ', output_schema: schemas/gone.json') + END, 'names the file "schemas/gone.json"'],
    ['an unknown secret', script('first', 'done', ', secrets: [TOKEN]') + END, 'names the secret "TOKEN"'],
    ['an unknown action', '  first: { type: action, action: shop.buy, next: done }\n' + END, 'names the action "shop.buy"'],
    ['an unknown skill', agent('skill_choice: all').replace('skills/reading', 'skills/gone'), 'uses the skill "skills/gone"'],
    ['an unknown tool', agent('skill_choice: all, tools: [{ use: "mcp:a/b", effect: read }]'), 'uses the tool "mcp:a/b"'],
    ['a write tool without a maximum', agent('skill_choice: all, tools: [{ use: "mcp:a/b", effect: write }]'), 'a write tool needs max_calls'],
    ['a skill choice without a way out', agent('max_tool_calls: 1'), 'on_no_skill: is required'],
    ['a way out that is not a person', agent('on_no_skill: done'), 'must go to a person'],
    ['an unknown field', '  first: { type: end, outcome: done, extra: 1 }\n', 'extra'],
    ['an unknown step type', '  first: { type: chat }\n', 'steps.first'],
    ['a wait without a timeout', '  first: { type: wait, for: email_reply, from: $.trigger.email.from, next: done, on_timeout: done }\n' + END, 'steps.first.timeout'],
    ['a wait for somebody else', '  first: { type: wait, for: email_reply, from: a@b.c, timeout: P1D, next: done, on_timeout: done }\n' + END, 'steps.first.from'],
    ['a reply to a chosen address', '  first: { type: action, action: email.reply, input: { template: templates/hello.md, to: a@b.c }, next: done }\n' + END, 'only to the original sender'],
    ['a reference to a later step', script('first', 'second', ', input: { a: $.steps.second.output }') + script('second', 'done') + END, 'may have no value here'],
    ['a reference to a field that is not in the schema',
      script('first', 'second', ', output_schema: schemas/item.json') + script('second', 'done', ', input: { a: $.steps.first.output.price }') + END, 'does not have'],
    ['a reference to a step that does not exist', script('first', 'done', ', input: { a: $.visits.gone }') + END, 'names a step that does not exist'],
    ['a reference with an unknown root', script('first', 'done', ', input: { a: $.secrets.x }') + END, 'must start with'],
  ])('refuses %s', (_name, steps, message) => {
    expect(problems(steps)).toContain(message)
  })

  test('refuses the output of an approval on the path where nobody decided', () => {
    const steps = '  first: { type: approval, assignees: ann, options: [yes], timeout: P1D, next: done, on_timeout: after }\n'
      + script('after', 'done', ', input: { a: $.steps.first.output }') + END
    expect(problems(steps)).toContain('may have no value here')
  })

  test('refuses a value that only one of two paths has', () => {
    const steps = '  first: { type: branch, when: [{ if: { path: $.trigger.email.text, op: is_empty }, next: extra }], else: last }\n'
      + script('extra', 'last') + script('last', 'done', ', input: { a: $.steps.extra.output }') + END
    expect(problems(steps)).toContain('may have no value here')
  })

  test('refuses a template field that the step does not provide', () => {
    const steps = '  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }\n' + END
    expect(problems(steps, { 'templates/hello.md': 'Hello {{ name }}' })).toContain('uses "name"')
    expect(problems(steps, { 'templates/hello.md': 'Hello {{ name' })).toContain('placeholder')
  })

  test('refuses a skill whose name differs from its folder', () => {
    expect(problems(agent('skill_choice: all'), { 'skills/reading/SKILL.md': '---\nname: other\ndescription: x\n---\n' }))
      .toContain('must be the same as its folder')
  })

  test('refuses an email step in a flow that is started by hand', () => {
    const steps = '  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: person }\n' + PERSON
    expect(problems(steps, {}, 'trigger: { type: manual, description: By hand. }')).toContain('email trigger')
  })
})

test('durations', () => {
  expect(parseDuration('P5D')).toBe(432_000_000)
  expect(parseDuration('P1DT1H1M1S')).toBe(90_061_000)
  for (const wrong of ['P1M', 'P', 'PT', 'P1DT', '5 days', 'PT0S', 'P999D']) expect(parseDuration(wrong)).toBeNull()
})

test('references read only what exists, at any depth', () => {
  const scope = {
    trigger: { email: { from: 'a@b.c' } }, run: {}, replies: [{ text: 'one' }], outputs: { read: { items: [1, 2] } }, visits: { read: 2 },
  }
  const value = { a: ['$.steps.read.output.items.1', '$.replies.0.text'], b: '$.visits.read', c: '$.trigger.constructor', d: 'plain' }
  expect(resolveValue(value, scope)).toEqual({ a: [2, 'one'], b: 2, c: null, d: 'plain' })
  expect(() => resolveValue('$.steps.other.output', scope)).toThrow('no output yet')
})

test('templates fill in text and refuse empty values', () => {
  expect(renderTemplate('{{ a.b }} and {{list}}', { a: { b: '$& {{ x }}' }, list: ['x', 2] })).toBe('$& {{ x }} and x, 2')
  expect(() => renderTemplate('{{ a }}', { a: null })).toThrow('no text value')
})

test('text that PostgreSQL cannot store is cleaned', () => {
  expect(toJson({ a: 'x\u0000y', b: '\ud800', c: undefined })).toEqual({ a: 'xy', b: '\ufffd' })
})

test('schema errors name the field', () => {
  expect(checkSchema('{"type":"object","required":["a"]}', {})).toEqual({ ok: false, message: expect.stringContaining("'a'") })
})
