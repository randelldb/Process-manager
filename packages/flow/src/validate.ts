import { parse } from 'yaml'
import { z } from 'zod'
import { exitsOf, flowDefinition, type FlowDefinition, type Step, type ToolUse } from './definition.ts'
import { isObject } from './json.ts'
import { scriptToolPath, skillName, type Flow, type FlowFiles, type Skill } from './package.ts'
import { findReferences, isReference, parseReference } from './reference.ts'
import { compileSchema } from './schema.ts'
import { templateFields } from './template.ts'
import { flowTest, type FlowTest } from './test-case.ts'

export interface Problem {
  /** The file and the place in it, such as "flow.yaml steps.ask.next". */
  at: string
  message: string
}

/** What this installation offers to flows. email.reply always exists. */
export interface Catalog {
  actions: ReadonlySet<string>
  /** MCP tools, written as mcp:<server>/<tool>. */
  tools: ReadonlySet<string>
  secrets: ReadonlySet<string>
  /** Connections that can send events to a waiting run. */
  connections: ReadonlySet<string>
}

export const emptyCatalog: Catalog = {
  actions: new Set(), tools: new Set(), secrets: new Set(), connections: new Set(),
}

export const EMAIL_REPLY = 'email.reply'

export type Validation = { ok: true; flow: Flow } | { ok: false; problems: Problem[] }

/** Checks everything about a flow that can be known without running it. */
export function validateFlow(files: FlowFiles, catalog: Catalog): Validation {
  const problems: Problem[] = []
  const report = (at: string, message: string) => { problems.push({ at, message }) }

  for (const path of Object.keys(files)) {
    if (path.split('/').some((part) => part === '' || part === '.' || part === '..') || path.includes('\\')) {
      report(path, 'is not a valid path inside a flow')
    }
  }
  const definition = readYaml(files, 'flow.yaml', flowDefinition, report)
  if (!definition) return { ok: false, problems }

  const skills = readSkills(files, report)
  const tests = Object.keys(files).filter((path) => /^tests\/.+\.ya?ml$/.test(path)).sort()
    .map((path) => readYaml(files, path, flowTest, report))
    .filter((test): test is FlowTest => test !== undefined)

  checkGraph(definition, report)
  for (const [name, step] of Object.entries(definition.steps)) {
    checkStep(definition, name, step, files, skills, catalog, report)
  }
  if (definition.trigger.type === 'manual' && definition.trigger.input_schema) {
    checkSchemaFile(files, definition.trigger.input_schema, 'flow.yaml trigger.input_schema', report)
  }
  if (problems.length === 0) checkReferences(definition, files, report)

  return problems.length > 0 ? { ok: false, problems } : { ok: true, flow: { definition, files, skills, tests } }
}

type Report = (at: string, message: string) => void

function hasFile(files: FlowFiles, path: string): boolean {
  return Object.hasOwn(files, path)
}

function readYaml<T>(files: FlowFiles, path: string, schema: z.ZodType<T>, report: Report): T | undefined {
  if (!hasFile(files, path)) {
    report(path, 'is missing')
    return undefined
  }
  let content: unknown
  try {
    content = parse(files[path]!)
  } catch (error) {
    report(path, `is not valid YAML: ${(error as Error).message}`)
    return undefined
  }
  const result = schema.safeParse(content)
  if (result.success) return result.data
  for (const issue of result.error.issues) report(`${path} ${issue.path.join('.')}`.trim(), issue.message)
  return undefined
}

function readSkills(files: FlowFiles, report: Report): Record<string, Skill> {
  const skills: Record<string, Skill> = {}
  for (const [path, text] of Object.entries(files)) {
    const folder = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1]
    if (!folder) continue
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
    let header: unknown
    try {
      header = match && parse(match[1]!)
    } catch { /* reported below */ }
    if (!match || !isObject(header) || typeof header.name !== 'string' || typeof header.description !== 'string') {
      report(path, 'must start with a header that has a name and a description')
    } else if (header.name !== folder) {
      report(path, `has the name "${header.name}", which must be the same as its folder "${folder}"`)
    } else {
      skills[folder] = { name: folder, description: header.description, body: match[2]!.trim() }
    }
  }
  return skills
}

function checkGraph({ start, steps }: FlowDefinition, report: Report): void {
  if (!Object.hasOwn(steps, start)) report('flow.yaml start', `names the step "${start}", which does not exist`)
  const comesFrom = new Map<string, string[]>()
  for (const [name, step] of Object.entries(steps)) {
    for (const exit of exitsOf(step)) {
      if (!Object.hasOwn(steps, exit.to)) {
        report(`flow.yaml steps.${name}.${exit.field}`, `names the step "${exit.to}", which does not exist`)
      }
      comesFrom.set(exit.to, [...(comesFrom.get(exit.to) ?? []), name])
    }
  }
  const reached = spread([start], (name) =>
    Object.hasOwn(steps, name) ? exitsOf(steps[name]!).map((exit) => exit.to) : [])
  const finals = Object.keys(steps).filter((name) => exitsOf(steps[name]!).length === 0)
  const canEnd = spread(finals, (name) => comesFrom.get(name) ?? [])
  for (const name of Object.keys(steps)) {
    if (!reached.has(name)) report(`flow.yaml steps.${name}`, 'can never be reached')
    else if (!canEnd.has(name)) report(`flow.yaml steps.${name}`, 'is in an endless loop: no path from here reaches an end')
  }
}

function spread(from: string[], next: (name: string) => string[]): Set<string> {
  const seen = new Set(from)
  const queue = [...from]
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    for (const other of next(name)) {
      if (!seen.has(other)) {
        seen.add(other)
        queue.push(other)
      }
    }
  }
  return seen
}

function checkSchemaFile(files: FlowFiles, path: string, at: string, report: Report): void {
  if (!hasFile(files, path)) return report(at, `names the file "${path}", which does not exist`)
  try {
    compileSchema(files[path]!)
  } catch (error) {
    report(path, `is not a valid JSON Schema: ${(error as Error).message}`)
  }
}

function checkStep(
  flow: FlowDefinition, name: string, step: Step, files: FlowFiles,
  skills: Record<string, Skill>, catalog: Catalog, report: Report,
): void {
  const at = (field: string) => `flow.yaml steps.${name}.${field}`
  if ('output_schema' in step && step.output_schema) {
    checkSchemaFile(files, step.output_schema, at('output_schema'), report)
  }
  const fromEmail = flow.trigger.type === 'email'

  switch (step.type) {
    case 'agent': {
      const seen = new Map<string, ToolUse>()
      const checkTool = (tool: ToolUse, field: string) => {
        const path = scriptToolPath(tool.use)
        if (path ? !hasFile(files, path) : !catalog.tools.has(tool.use)) {
          report(at(field), `uses the tool "${tool.use}", which does not exist`)
        }
        const earlier = seen.get(tool.use)
        if (earlier && (earlier.effect !== tool.effect || earlier.max_calls !== tool.max_calls)) {
          report(at(field), `lists the tool "${tool.use}" twice with different settings`)
        }
        seen.set(tool.use, tool)
      }
      step.tools.forEach((tool, index) => checkTool(tool, `tools.${index}`))
      step.skills.forEach((skill, index) => {
        if (!skill.use.startsWith('skills/') || !Object.hasOwn(skills, skillName(skill.use))) {
          report(at(`skills.${index}`), `uses the skill "${skill.use}", which does not exist`)
        }
        skill.tools.forEach((tool, toolIndex) => checkTool(tool, `skills.${index}.tools.${toolIndex}`))
      })
      if (step.skill_choice === 'by_request') {
        const fallback = step.on_no_skill && flow.steps[step.on_no_skill]
        if (!step.on_no_skill) {
          report(at('on_no_skill'), 'is required, because this step chooses its skills by request')
        } else if (fallback && fallback.type !== 'handoff' && fallback.type !== 'approval') {
          report(at('on_no_skill'), 'must go to a person, so to a handoff or an approval step')
        }
      } else if (step.on_no_skill) {
        report(at('on_no_skill'), 'has no meaning when skill_choice is all')
      }
      break
    }
    case 'script':
      if (!step.run.startsWith('scripts/') || !hasFile(files, step.run)) {
        report(at('run'), `names the script "${step.run}", which does not exist`)
      }
      for (const secret of step.secrets) {
        if (!catalog.secrets.has(secret)) report(at('secrets'), `names the secret "${secret}", which does not exist`)
      }
      break
    case 'action':
      if (step.action === EMAIL_REPLY) checkEmailReply(step.input, fromEmail, files, at, report)
      else if (!catalog.actions.has(step.action)) {
        report(at('action'), `names the action "${step.action}", which does not exist`)
      }
      break
    case 'branch':
      step.when.forEach((option, index) => {
        if (!isReference(option.if.path)) report(at(`when.${index}.if.path`), 'must be a reference that starts with $.')
      })
      break
    case 'wait':
      if (step.for === 'email_reply' && !fromEmail) {
        report(at('for'), 'can wait for a reply only in a flow with an email trigger')
      }
      if (step.for === 'connection_event' && !catalog.connections.has(step.connection)) {
        report(at('connection'), `names the connection "${step.connection}", which does not exist`)
      }
      break
  }
}

function checkEmailReply(
  input: Record<string, unknown>, fromEmail: boolean, files: FlowFiles,
  at: (field: string) => string, report: Report,
): void {
  if (!fromEmail) report(at('action'), 'can reply only in a flow with an email trigger')
  for (const field of ['to', 'cc', 'bcc']) {
    if (field in input) report(at(`input.${field}`), 'is not allowed: a reply goes only to the original sender')
  }
  const template = input.template
  if (typeof template !== 'string' || !hasFile(files, template)) {
    return report(at('input.template'), 'must name a template file in this flow')
  }
  try {
    for (const [root] of templateFields(files[template]!)) {
      if (root === 'template' || !Object.hasOwn(input, root!)) {
        report(template, `uses "${root}", which the step does not give it (${at('input')})`)
      }
    }
  } catch (error) {
    report(template, (error as Error).message)
  }
}

/** Checks that each reference names something that exists and that always has a value at that point. */
function checkReferences(flow: FlowDefinition, files: FlowFiles, report: Report): void {
  const available = outputsAlwaysPresent(flow)
  for (const [name, step] of Object.entries(flow.steps)) {
    const at = `flow.yaml steps.${name}`
    const references = findReferences(step)
    if (step.type === 'action' && step.action === EMAIL_REPLY) {
      for (const [root, ...path] of templateFields(files[step.input.template as string]!)) {
        const source = step.input[root!]
        if (isReference(source)) references.push([source, ...path].join('.'))
      }
    }
    for (const text of new Set(references)) {
      try {
        const reference = parseReference(text)
        if (reference.root === 'visits' && !Object.hasOwn(flow.steps, reference.step)) {
          report(at, `"${text}" names a step that does not exist`)
        }
        if (reference.root === 'trigger') {
          const expected = flow.trigger.type === 'email' ? 'email' : 'input'
          if (reference.path[0] !== expected) report(at, `"${text}" must start with $.trigger.${expected}`)
          else if (expected === 'email' && reference.path[1] && !EMAIL_FIELDS.has(reference.path[1])) {
            report(at, `"${text}" names an email field that does not exist`)
          }
        }
        if (reference.root === 'run' && !RUN_FIELDS.has(reference.path[0] ?? '')) {
          report(at, `"${text}" names a run field that does not exist`)
        }
        if (reference.root === 'output') {
          const source = Object.hasOwn(flow.steps, reference.step) ? flow.steps[reference.step] : undefined
          if (!source) report(at, `"${text}" names a step that does not exist`)
          else if (!available.get(name)!.has(reference.step)) {
            report(at, `"${text}" may have no value here, because "${reference.step}" has not always given an output before this step`)
          } else if ('output_schema' in source && source.output_schema
            && !schemaAllows(JSON.parse(files[source.output_schema]!), reference.path)) {
            report(at, `"${text}" names a field that ${source.output_schema} does not have`)
          }
        }
      } catch (error) {
        report(at, (error as Error).message)
      }
    }
  }
}

const EMAIL_FIELDS = new Set(['from', 'to', 'subject', 'text', 'message_id', 'received_at'])
const RUN_FIELDS = new Set(['id', 'flow', 'version', 'started_at'])

/** For each step, the steps that have an output on every path that leads to it. */
function outputsAlwaysPresent({ start, steps }: FlowDefinition): Map<string, Set<string>> {
  const all = new Set(Object.keys(steps))
  const before = new Map([...all].map((name) => [name, name === start ? new Set<string>() : new Set(all)]))
  for (let changed = true; changed;) {
    changed = false
    for (const [name, step] of Object.entries(steps)) {
      for (const exit of exitsOf(step)) {
        const after = new Set(before.get(name))
        if (exit.output) after.add(name)
        else after.delete(name)
        const target = before.get(exit.to)!
        for (const item of target) {
          if (!after.has(item)) {
            target.delete(item)
            changed = true
          }
        }
      }
    }
  }
  return before
}

/** False only when the schema is certain to forbid the field. */
function schemaAllows(schema: unknown, path: string[]): boolean {
  let current = schema
  for (const field of path) {
    if (!isObject(current) || !isObject(current.properties)) return true
    if (!Object.hasOwn(current.properties, field)) return current.additionalProperties !== false
    current = current.properties[field]
  }
  return true
}
