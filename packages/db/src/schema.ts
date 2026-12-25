import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const id = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());
const createdAt = () =>
  text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString());
const updatedAt = () =>
  text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString());

/** Key/value settings. Values are JSON. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
});

/**
 * Encrypted secrets. `system` secrets (e.g. the LLM API key) are managed through Settings,
 * are hidden from the secrets list and can never be linked to a process.
 */
export const secrets = sqliteTable('secrets', {
  id: id(),
  name: text('name').notNull().unique(),
  encryptedValue: text('encrypted_value').notNull(),
  system: integer('system', { mode: 'boolean' }).notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const processes = sqliteTable('processes', {
  id: id(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const processSecrets = sqliteTable(
  'process_secrets',
  {
    processId: text('process_id')
      .notNull()
      .references(() => processes.id, { onDelete: 'cascade' }),
    secretId: text('secret_id')
      .notNull()
      .references(() => secrets.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.processId, t.secretId] })],
);

export const steps = sqliteTable(
  'steps',
  {
    id: id(),
    processId: text('process_id')
      .notNull()
      .references(() => processes.id, { onDelete: 'cascade' }),
    order: integer('order').notNull(),
    name: text('name').notNull(),
    instructions: text('instructions').notNull().default(''),
    skills: text('skills', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    tools: text('tools', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    requireHuman: integer('require_human', { mode: 'boolean' }).notNull().default(false),
    /** Ids of the steps this step runs after (same process). Empty: it starts right away. */
    dependsOn: text('depends_on', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
  },
  (t) => [index('steps_process_idx').on(t.processId, t.order)],
);

export const triggers = sqliteTable('triggers', {
  id: id(),
  type: text('type', { enum: ['email'] }).notNull(),
  name: text('name').notNull().default(''),
  config: text('config', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const inboundMessageStatuses = ['routed', 'unrecognized', 'rejected', 'dismissed'] as const;
export type InboundMessageStatus = (typeof inboundMessageStatuses)[number];

export const inboundMessages = sqliteTable(
  'inbound_messages',
  {
    id: id(),
    triggerId: text('trigger_id').references(() => triggers.id, { onDelete: 'set null' }),
    /** RFC 5322 Message-ID, used to avoid processing the same mail twice. */
    messageId: text('message_id'),
    from: text('from').notNull(),
    subject: text('subject').notNull().default(''),
    body: text('body').notNull().default(''),
    receivedAt: text('received_at').notNull(),
    status: text('status', { enum: inboundMessageStatuses }).notNull(),
    routingReason: text('routing_reason'),
    runId: text('run_id'),
    createdAt: createdAt(),
  },
  (t) => [index('inbound_messages_message_id_idx').on(t.triggerId, t.messageId)],
);

export const runStatuses = ['queued', 'running', 'waiting_for_human', 'done', 'failed'] as const;
export type RunStatus = (typeof runStatuses)[number];

export const runs = sqliteTable(
  'runs',
  {
    id: id(),
    processId: text('process_id')
      .notNull()
      .references(() => processes.id, { onDelete: 'cascade' }),
    inboundMessageId: text('inbound_message_id').references(() => inboundMessages.id, {
      onDelete: 'set null',
    }),
    /** The trigger input (the e-mail or the "Run now" test input), as given to the agent. */
    input: text('input').notNull(),
    /** Snapshot of the process and its steps at the moment the run was created. */
    processSnapshot: text('process_snapshot', { mode: 'json' }).notNull(),
    status: text('status', { enum: runStatuses }).notNull().default('queued'),
    currentStepId: text('current_step_id'),
    error: text('error'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    toolCalls: integer('tool_calls').notNull().default(0),
    cost: real('cost').notNull().default(0),
    restartedFromRunId: text('restarted_from_run_id'),
    createdAt: createdAt(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (t) => [index('runs_status_idx').on(t.status), index('runs_created_idx').on(t.createdAt)],
);

export const runStepStatuses = [
  'pending',
  'running',
  'waiting_for_human',
  'done',
  'failed',
] as const;
export type RunStepStatus = (typeof runStepStatuses)[number];

export const runSteps = sqliteTable(
  'run_steps',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepId: text('step_id').notNull(),
    order: integer('order').notNull(),
    name: text('name').notNull(),
    status: text('status', { enum: runStepStatuses }).notNull().default('pending'),
    output: text('output'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cost: real('cost').notNull().default(0),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (t) => [index('run_steps_run_idx').on(t.runId, t.order)],
);

export const runEventTypes = [
  'message',
  'tool_call',
  'tool_result',
  'human_question',
  'human_answer',
  'status_change',
  'error',
] as const;
export type RunEventType = (typeof runEventTypes)[number];

/** Append-only log. The auto-increment id gives a stable order and is used as SSE event id. */
export const runEvents = sqliteTable(
  'run_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    runStepId: text('run_step_id'),
    type: text('type', { enum: runEventTypes }).notNull(),
    payload: text('payload', { mode: 'json' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('run_events_run_idx').on(t.runId, t.id)],
);

export const humanRequestKinds = ['question', 'approval'] as const;
export type HumanRequestKind = (typeof humanRequestKinds)[number];

export const humanRequests = sqliteTable(
  'human_requests',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    runStepId: text('run_step_id'),
    kind: text('kind', { enum: humanRequestKinds }).notNull(),
    question: text('question').notNull(),
    answer: text('answer'),
    /** Only for approvals. */
    decision: text('decision', { enum: ['approved', 'rejected'] }),
    /** For questions: the ask_human tool call that the answer resolves. */
    toolCallId: text('tool_call_id'),
    /** True once the answer has been added to the run conversation. */
    applied: integer('applied', { mode: 'boolean' }).notNull().default(false),
    createdAt: createdAt(),
    answeredAt: text('answered_at'),
  },
  (t) => [index('human_requests_open_idx').on(t.answeredAt)],
);

export const assistantMessages = sqliteTable(
  'assistant_messages',
  {
    id: id(),
    sessionId: text('session_id').notNull(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    /** Message parts as JSON (text, tool calls, change summaries). */
    content: text('content', { mode: 'json' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('assistant_messages_session_idx').on(t.sessionId, t.createdAt)],
);

/**
 * The agent conversation of a run, one row per message (system/user/assistant/tool), in order.
 * This is the durable state that lets a run pause for a human and resume after a restart.
 * `run_step_id` is the step whose turn produced the message. A step's conversation is its own
 * messages after those of its chain of single parents (see RunEngine.conversationChain). Rows
 * with a null `run_step_id` come from before steps had dependencies and belong to the start.
 */
export const runMessages = sqliteTable(
  'run_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    runStepId: text('run_step_id'),
    message: text('message', { mode: 'json' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('run_messages_run_idx').on(t.runId, t.id)],
);
