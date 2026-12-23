import type { Flow, Json } from '@process-manager/flow'
import type { Change, RunData } from './run.ts'

/** A run that this worker may work on until its lease ends. */
export interface Claim {
  runId: string
  /** Goes up with every claim, so that a worker that lost its lease cannot save anything. */
  fence: number
  flow: Flow
  data: RunData
}

export interface ToolCallRecord {
  number: number
  tool: string
  effect: 'read' | 'write' | null
  input: Json
}

export interface ToolCallResult {
  status: 'succeeded' | 'failed' | 'refused'
  output?: Json
  error?: string
}

/** Thrown when another worker or an operator has taken over the run. */
export class LeaseLost extends Error {}

/** What the engine needs from the database. Every write must throw LeaseLost when the claim is no longer valid. */
export interface RunStore {
  readonly leaseMs: number
  /** Returns null when the run is not ready, or when another worker has it. */
  claim(runId: string): Promise<Claim | null>
  renew(claim: Claim): Promise<void>
  /** Records that an attempt begins, before anything happens outside the database. */
  begin(claim: Claim, data: RunData, input: Json): Promise<void>
  beginToolCall(claim: Claim, data: RunData, call: ToolCallRecord): Promise<void>
  finishToolCall(claim: Claim, number: number, result: ToolCallResult): Promise<void>
  /** Saves the result of a step and what comes next in one transaction. */
  commit(claim: Claim, change: Change): Promise<void>
}
