import { z } from 'zod'
import { parseDuration } from './duration.ts'
import type { Json } from './json.ts'

const stepName = z.string().regex(/^[a-z][a-z0-9_]*$/, 'must use lower-case letters, digits and underscores')
const duration = z.string().refine((text) => parseDuration(text) !== null,
  'must be an ISO 8601 duration of at most 366 days without years or months, such as P5D or PT30S')
const json: z.ZodType<Json> = z.json() as z.ZodType<Json>
const input = z.record(z.string(), json)

const toolUse = z.strictObject({
  use: z.string().regex(/^(script|mcp):[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+$/,
    'must look like script:<skill>/<file> or mcp:<server>/<tool>'),
  effect: z.enum(['read', 'write']),
  max_calls: z.int().min(1).max(100).optional(),
}).refine((tool) => tool.effect === 'read' || tool.max_calls !== undefined,
  'a write tool needs max_calls')

const skillUse = z.union([
  z.string().transform((use) => ({ use, tools: [] as ToolUse[] })),
  z.strictObject({ use: z.string(), tools: z.array(toolUse).default([]) }),
])

const condition = z.strictObject({
  path: z.string(),
  op: z.enum(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'not_empty']),
  value: json.optional(),
}).superRefine(({ op, value }, context) => {
  const unary = op === 'is_empty' || op === 'not_empty'
  if (unary && value !== undefined) context.addIssue(`${op} takes no value`)
  if (!unary && value === undefined) context.addIssue(`${op} needs a value`)
  if (op === 'in' && value !== undefined && !Array.isArray(value)) context.addIssue('in needs a list as its value')
  if (['gt', 'gte', 'lt', 'lte'].includes(op) && value !== undefined && typeof value !== 'number') {
    context.addIssue(`${op} needs a number as its value`)
  }
})

const agentStep = z.strictObject({
  type: z.literal('agent'),
  input,
  skill_choice: z.enum(['by_request', 'all']).default('by_request'),
  skills: z.array(skillUse).min(1),
  tools: z.array(toolUse).default([]),
  max_tool_calls: z.int().min(0).max(200).default(10),
  model: z.string().regex(/^[^/\s]+\/\S+$/, 'must look like provider/model-name').optional(),
  output_schema: z.string(),
  next: stepName,
  on_no_skill: stepName.optional(),
})

const scriptStep = z.strictObject({
  type: z.literal('script'),
  run: z.string(),
  input: input.default({}),
  secrets: z.array(z.string()).default([]),
  network: z.array(z.string()).default([]),
  timeout: duration.default('PT1M'),
  retry_safe: z.boolean().default(false),
  output_schema: z.string().optional(),
  next: stepName,
})

const actionStep = z.strictObject({
  type: z.literal('action'),
  action: z.string().regex(/^[a-z0-9_-]+\.[a-z0-9_]+$/, 'must look like connector.operation'),
  input: input.default({}),
  timeout: duration.default('PT1M'),
  retry_safe: z.boolean().default(false),
  output_schema: z.string().optional(),
  next: stepName,
})

const approvalStep = z.strictObject({
  type: z.literal('approval'),
  assignees: z.union([z.string().min(1).transform((name) => [name]), z.array(z.string().min(1)).min(1)]),
  show: input.default({}),
  options: z.array(z.string().min(1)).min(1)
    .refine((options) => new Set(options).size === options.length, 'must not repeat an option'),
  timeout: duration.optional(),
  next: stepName,
  on_timeout: stepName.optional(),
}).refine((step) => (step.timeout === undefined) === (step.on_timeout === undefined),
  'timeout and on_timeout must be given together')

const branchStep = z.strictObject({
  type: z.literal('branch'),
  when: z.array(z.strictObject({ if: condition, next: stepName })).min(1),
  else: stepName,
})

const replyWait = z.strictObject({
  type: z.literal('wait'),
  for: z.literal('email_reply'),
  from: z.literal('$.trigger.email.from', 'must be $.trigger.email.from, because replies go only to the original sender'),
  timeout: duration,
  next: stepName,
  on_timeout: stepName,
})

const eventWait = z.strictObject({
  type: z.literal('wait'),
  for: z.literal('connection_event'),
  connection: z.string().min(1),
  correlation: z.string().min(1),
  output_schema: z.string(),
  timeout: duration,
  next: stepName,
  on_timeout: stepName,
})

const step = z.discriminatedUnion('type', [
  agentStep,
  scriptStep,
  actionStep,
  approvalStep,
  branchStep,
  z.discriminatedUnion('for', [replyWait, eventWait]),
  z.strictObject({ type: z.literal('handoff'), reason: z.string().min(1) }),
  z.strictObject({ type: z.literal('end'), outcome: z.string().min(1) }),
])

const trigger = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('email'),
    description: z.string().min(1),
    not_for: z.array(z.string()).default([]),
    rules: z.array(z.strictObject({ to: z.string().optional(), mailbox: z.string().optional() })
      .refine((rule) => rule.to !== undefined || rule.mailbox !== undefined, 'needs to or mailbox')).default([]),
  }),
  z.strictObject({
    type: z.literal('manual'),
    description: z.string().min(1),
    input_schema: z.string().optional(),
  }),
])

export const flowDefinition = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, 'must use lower-case letters, digits and hyphens'),
  name: z.string().min(1),
  trigger,
  limits: z.strictObject({
    max_step_visits: z.int().min(1).max(1000).default(30),
    max_model_tokens: z.int().min(1).default(100_000),
  }).prefault({}),
  start: stepName,
  steps: z.record(stepName, step),
})

export type FlowDefinition = z.infer<typeof flowDefinition>
export type Step = z.infer<typeof step>
export type StepOf<Type extends Step['type']> = Extract<Step, { type: Type }>
export type AgentStep = StepOf<'agent'>
export type Condition = z.infer<typeof condition>
export type ToolUse = z.infer<typeof toolUse>

/** Where a step can go. `output` tells whether the step has an output when this way is taken. */
export interface Exit {
  field: string
  to: string
  output: boolean
}

export function exitsOf(step: Step): Exit[] {
  const exits: Exit[] = []
  if (step.type === 'branch') {
    step.when.forEach((option, index) => exits.push({ field: `when.${index}.next`, to: option.next, output: false }))
    exits.push({ field: 'else', to: step.else, output: false })
  }
  if ('next' in step) exits.push({ field: 'next', to: step.next, output: true })
  if ('on_timeout' in step && step.on_timeout) exits.push({ field: 'on_timeout', to: step.on_timeout, output: false })
  if ('on_no_skill' in step && step.on_no_skill) {
    exits.push({ field: 'on_no_skill', to: step.on_no_skill, output: false })
  }
  return exits
}
