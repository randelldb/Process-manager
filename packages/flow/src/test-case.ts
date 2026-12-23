import { z } from 'zod'
import type { Json } from './json.ts'

const json = z.json() as z.ZodType<Json>

/** A sample in the tests/ folder of a flow: what comes in, what the outside world answers, and the expected path. */
export const flowTest = z.strictObject({
  name: z.string().min(1),
  email: z.strictObject({ from: z.string(), subject: z.string(), text: z.string() }).optional(),
  input: json.optional(),
  /** Answers of the model, per step and per visit. */
  model: z.record(z.string(), z.array(z.union([
    z.strictObject({ open_skills: z.array(z.string()).default([]), output: json }),
    z.strictObject({ no_skill: z.string() }),
  ]))).default({}),
  /** Outputs of script steps, per step and per visit. */
  scripts: z.record(z.string(), z.array(json)).default({}),
  /** Outputs of actions other than email.reply, per step and per visit. */
  actions: z.record(z.string(), z.array(json)).default({}),
  /** What happens each time the run waits, in order. */
  events: z.array(z.union([
    z.strictObject({ reply: z.string() }),
    z.strictObject({ decide: z.string() }),
    z.strictObject({ event: json }),
    z.strictObject({ timeout: z.literal(true) }),
  ])).default([]),
  expect: z.union([
    z.strictObject({ path: z.array(z.string()).min(1), outcome: z.string() }),
    z.strictObject({ path: z.array(z.string()).min(1), needs_attention: z.literal(true) }),
  ]),
})

export type FlowTest = z.infer<typeof flowTest>
