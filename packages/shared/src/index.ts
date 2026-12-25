import { z } from 'zod';

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export const loginInputSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginInputSchema>;

export const meSchema = z.object({ username: z.string() });
export type Me = z.infer<typeof meSchema>;

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** Secret names are used as environment variable names. */
export const secretNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, 'Use an environment variable name, e.g. GITHUB_TOKEN')
  .max(100);

export const createSecretInputSchema = z.object({
  name: secretNameSchema,
  value: z.string().min(1),
});
export type CreateSecretInput = z.infer<typeof createSecretInputSchema>;

export const updateSecretInputSchema = z.object({
  value: z.string().min(1),
});
export type UpdateSecretInput = z.infer<typeof updateSecretInputSchema>;

/** What the API returns for a secret. The value is never included. */
export const secretSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SecretSummary = z.infer<typeof secretSummarySchema>;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const llmSettingsSchema = z.object({
  baseUrl: z.string(),
  model: z.string(),
  /** Price in the user's currency per 1 million input tokens. */
  inputPricePerMillion: z.number().nonnegative(),
  /** Price in the user's currency per 1 million output tokens. */
  outputPricePerMillion: z.number().nonnegative(),
  hasApiKey: z.boolean(),
});
export type LlmSettings = z.infer<typeof llmSettingsSchema>;

export const updateLlmSettingsInputSchema = z.object({
  baseUrl: z.url(),
  model: z.string().min(1),
  inputPricePerMillion: z.number().nonnegative(),
  outputPricePerMillion: z.number().nonnegative(),
  /** When set, replaces the stored API key. When omitted, the stored key is kept. */
  apiKey: z.string().min(1).optional(),
});
export type UpdateLlmSettingsInput = z.infer<typeof updateLlmSettingsInputSchema>;

export const webSearchProviderSchema = z.enum(['tavily', 'brave']);
export type WebSearchProvider = z.infer<typeof webSearchProviderSchema>;

export const webSearchSettingsSchema = z.object({
  /** True: the keyless ring of free providers (Exa, Parallel, Firecrawl, Keenable). */
  keyless: z.boolean(),
  /** The own provider, used when `keyless` is false. */
  provider: webSearchProviderSchema,
  hasApiKey: z.boolean(),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

export const updateWebSearchSettingsInputSchema = z.object({
  keyless: z.boolean(),
  provider: webSearchProviderSchema,
  apiKey: z.string().min(1).optional(),
});
export type UpdateWebSearchSettingsInput = z.infer<typeof updateWebSearchSettingsInputSchema>;

export const runLimitsSchema = z.object({
  maxToolCalls: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
});
export type RunLimits = z.infer<typeof runLimitsSchema>;

export const systemPromptSchema = z.object({
  systemPrompt: z.string(),
});
export type SystemPromptSettings = z.infer<typeof systemPromptSchema>;

// ---------------------------------------------------------------------------
// Router instructions (/data/router/ROUTER.md)
// ---------------------------------------------------------------------------

export const routerInstructionsInputSchema = z.object({
  instructions: z.string().trim().min(1, 'The instructions cannot be empty').max(50_000),
});
export type RouterInstructionsInput = z.infer<typeof routerInstructionsInputSchema>;

export type RouterInstructions = {
  /** The editable markdown (contents of ROUTER.md). */
  instructions: string;
  /** Fixed rules that are always added after the instructions. */
  guardrails: string;
  /** True when the instructions are the built-in default. */
  isDefault: boolean;
  /** Where the file lives inside the container. */
  path: string;
};

export const settingsSchema = z.object({
  llm: llmSettingsSchema,
  webSearch: webSearchSettingsSchema,
  limits: runLimitsSchema,
  systemPrompt: z.string(),
});
export type Settings = z.infer<typeof settingsSchema>;

export const testConnectionResultSchema = z.object({
  ok: z.boolean(),
  reply: z.string().optional(),
  error: z.string().optional(),
});
export type TestConnectionResult = z.infer<typeof testConnectionResultSchema>;

// ---------------------------------------------------------------------------
// Generic
// ---------------------------------------------------------------------------

export const apiErrorSchema = z.object({
  error: z.string(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** Stable tool ids. The engine implements them; steps reference them. */
export const toolIds = [
  'bash',
  'read_file',
  'write_file',
  'list_files',
  'run_script',
  'web_search',
  'fetch_url',
  'read_skill',
  'ask_human',
  'complete_step',
] as const;
export type ToolId = (typeof toolIds)[number];
export const toolIdSchema = z.enum(toolIds);

export type ToolInfo = { id: ToolId; name: string; description: string; alwaysOn?: boolean };

export const toolRegistry: ToolInfo[] = [
  { id: 'bash', name: 'Bash', description: 'Run shell commands in the run workspace (sandboxed).' },
  {
    id: 'read_file',
    name: 'Read file',
    description: 'Read a file from the workspace or the scripts.',
  },
  { id: 'write_file', name: 'Write file', description: 'Write a file in the run workspace.' },
  {
    id: 'list_files',
    name: 'List files',
    description: 'List files in the workspace or the scripts.',
  },
  { id: 'run_script', name: 'Run script', description: 'Run a global or process-specific script.' },
  { id: 'web_search', name: 'Web search', description: 'Search the web.' },
  {
    id: 'fetch_url',
    name: 'Fetch URL',
    description: 'Fetch a web page and return the readable text.',
  },
  {
    id: 'read_skill',
    name: 'Read skill',
    description: 'Load the full content of a skill by name.',
  },
  {
    id: 'ask_human',
    name: 'Ask human',
    description: 'Pause the run and ask the human a question.',
  },
  {
    id: 'complete_step',
    name: 'Complete step',
    description: 'End the current step with its output. Always available.',
    alwaysOn: true,
  },
];

// ---------------------------------------------------------------------------
// Skills (Agent Skills format: /data/skills/<name>/SKILL.md)
// ---------------------------------------------------------------------------

/** Agent Skills naming rules: lowercase letters, digits and single hyphens, max 64. */
export const skillNameSchema = z
  .string()
  .max(64)
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    'Use lowercase letters, digits and hyphens, e.g. check-licence',
  );

export const skillInputSchema = z.object({
  name: skillNameSchema,
  description: z.string().trim().min(1, 'A description is required').max(1024),
  /** Markdown instructions (the part after the frontmatter). */
  body: z.string(),
});
export type SkillInput = z.infer<typeof skillInputSchema>;

export const skillUpdateSchema = skillInputSchema.omit({ name: true });
export type SkillUpdate = z.infer<typeof skillUpdateSchema>;

export type SkillSummary = {
  name: string;
  description: string;
  /** Set when the SKILL.md on disk could not be parsed. */
  error?: string;
};

export type Skill = SkillSummary & {
  body: string;
  /** Other files in the skill folder, relative paths. Read-only in the UI. */
  files: string[];
  updatedAt: string;
};

// ---------------------------------------------------------------------------
// Scripts (/data/scripts/global/ and /data/scripts/<process-id>/)
// ---------------------------------------------------------------------------

export const scriptFileNameSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/, 'Use letters, digits, dots, dashes and underscores');

/** `global` or a process id. */
export const scriptScopeSchema = z.union([z.literal('global'), z.uuid()]);
export type ScriptScope = z.infer<typeof scriptScopeSchema>;

export const scriptInputSchema = z.object({
  scope: scriptScopeSchema,
  name: scriptFileNameSchema,
  content: z.string().max(1_000_000),
});
export type ScriptInput = z.infer<typeof scriptInputSchema>;

export const scriptUpdateSchema = z.object({ content: z.string().max(1_000_000) });

export type ScriptSummary = {
  scope: ScriptScope;
  /** Process name for process-specific scripts. */
  scopeLabel: string;
  name: string;
  size: number;
  updatedAt: string;
};
export type Script = ScriptSummary & { content: string };

// ---------------------------------------------------------------------------
// Processes and steps
// ---------------------------------------------------------------------------

export const stepInputSchema = z.object({
  /** Existing step id; omit for a new step. */
  id: z.uuid().optional(),
  name: z.string().trim().min(1, 'A step needs a name').max(200),
  instructions: z.string().max(50_000),
  skills: z.array(skillNameSchema).max(50),
  tools: z.array(toolIdSchema).max(toolIds.length),
  requireHuman: z.boolean(),
  /**
   * The steps this step runs after, as indexes into the `steps` array; each must be lower than
   * the step's own index. The step starts when all of them are done. `[]`: the step starts right
   * away. Left out: after the previous step (or right away for the first step).
   */
  after: z
    .array(z.number().int().nonnegative())
    .max(50)
    .optional()
    .describe(
      'Indexes (0-based) of earlier steps in this list that must finish before this step starts. ' +
        'Omit to run after the previous step. Steps with the same "after" run at the same time.',
    ),
});
export type StepInput = z.input<typeof stepInputSchema>;

export const processInputSchema = z.object({
  name: z.string().trim().min(1, 'A process needs a name').max(200),
  description: z.string().max(5_000),
  enabled: z.boolean(),
  secretIds: z.array(z.string()).max(200),
  /** In an order where every step comes after the steps it depends on. */
  steps: z.array(stepInputSchema).min(1, 'A process needs at least one step').max(50),
});
export type ProcessInput = z.input<typeof processInputSchema>;

export type Step = {
  id: string;
  order: number;
  name: string;
  instructions: string;
  skills: string[];
  tools: ToolId[];
  requireHuman: boolean;
  /** Ids of the steps this step runs after. Empty: it starts right away. */
  dependsOn: string[];
};

/**
 * Fills in `dependsOn` for steps stored before dependencies existed (run snapshots): those ran
 * one after the other, so each depends on the previous step.
 */
export function withDependencies<T extends { id: string; dependsOn?: string[] }>(
  steps: T[],
): (T & { dependsOn: string[] })[] {
  return steps.map((s, i) => ({
    ...s,
    dependsOn: s.dependsOn ?? (i > 0 ? [steps[i - 1]!.id] : []),
  }));
}

/**
 * The layer of every step (by id) for a top-to-bottom layout: 0 for steps without
 * dependencies, otherwise one more than the deepest step it depends on.
 */
export function stepLayers(steps: { id: string; dependsOn: string[] }[]): Map<string, number> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const layers = new Map<string, number>();
  const visit = (id: string, seen: Set<string>): number => {
    const known = layers.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0; // a cycle; the editor and the API prevent these
    seen.add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const layer = deps.length ? Math.max(...deps.map((d) => visit(d, seen))) + 1 : 0;
    layers.set(id, layer);
    return layer;
  };
  for (const s of steps) visit(s.id, new Set());
  return layers;
}

export type ProcessSummary = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  stepCount: number;
  updatedAt: string;
};

export type Process = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  secretIds: string[];
  steps: Step[];
  createdAt: string;
  updatedAt: string;
};

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export type RunStatus = 'queued' | 'running' | 'waiting_for_human' | 'done' | 'failed';
export type RunStepStatus = 'pending' | 'running' | 'waiting_for_human' | 'done' | 'failed';

export const startRunInputSchema = z.object({
  /** Test input, as if it were the body of an e-mail. */
  input: z.string().trim().min(1, 'Give some input for the run').max(100_000),
});
export type StartRunInput = z.infer<typeof startRunInputSchema>;

export type RunSummary = {
  id: string;
  processId: string;
  processName: string;
  status: RunStatus;
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  cost: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Set when the run was started by an e-mail. */
  inboundMessageId: string | null;
};

export type RunStepView = {
  id: string;
  stepId: string;
  order: number;
  name: string;
  /** Step ids (`stepId`, not run step ids) of the steps this one runs after. */
  dependsOn: string[];
  status: RunStepStatus;
  output: string | null;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  startedAt: string | null;
  finishedAt: string | null;
};

export type RunEventView = {
  id: number;
  runStepId: string | null;
  type:
    | 'message'
    | 'tool_call'
    | 'tool_result'
    | 'human_question'
    | 'human_answer'
    | 'status_change'
    | 'error';
  payload: Record<string, unknown>;
  createdAt: string;
};

export type HumanRequestView = {
  id: string;
  runId: string;
  runStepId: string | null;
  kind: 'question' | 'approval';
  question: string;
  answer: string | null;
  decision: 'approved' | 'rejected' | null;
  createdAt: string;
  answeredAt: string | null;
};

export type RunDetail = RunSummary & {
  input: string;
  currentStepId: string | null;
  restartedFromRunId: string | null;
  steps: RunStepView[];
  humanRequests: HumanRequestView[];
};

// ---------------------------------------------------------------------------
// Human in the loop
// ---------------------------------------------------------------------------

export const answerHumanRequestInputSchema = z.object({
  /** The answer to a question, or an optional comment with an approval decision. */
  answer: z.string().max(20_000),
  decision: z.enum(['approved', 'rejected']).optional(),
});
export type AnswerHumanRequestInput = z.infer<typeof answerHumanRequestInputSchema>;

export type OpenHumanRequest = HumanRequestView & {
  processName: string;
  stepName: string | null;
};

// ---------------------------------------------------------------------------
// E-mail triggers and inbound messages
// ---------------------------------------------------------------------------

/** An address (alice@example.com) or a domain (example.com or @example.com). */
export const allowlistEntrySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(@?[a-z0-9.-]+\.[a-z]{2,}|[^@\s]+@[a-z0-9.-]+\.[a-z]{2,})$/,
    'Use an e-mail address or a domain',
  );

export const emailTriggerInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
  host: z.string().trim().min(1),
  port: z.number().int().min(1).max(65535),
  /** true: TLS from the start (port 993). false: STARTTLS when offered. */
  secure: z.boolean(),
  username: z.string().min(1),
  /** Required when creating; when omitted on update, the stored password is kept. */
  password: z.string().min(1).optional(),
  folder: z.string().trim().min(1).default('INBOX'),
  allowlist: z.array(allowlistEntrySchema).max(500),
});
export type EmailTriggerInput = z.infer<typeof emailTriggerInputSchema>;

export type TriggerConnectionState = {
  state: 'disabled' | 'connecting' | 'connected' | 'error';
  error?: string;
  since?: string;
};

export type EmailTrigger = Omit<EmailTriggerInput, 'password'> & {
  id: string;
  hasPassword: boolean;
  status: TriggerConnectionState;
  createdAt: string;
  updatedAt: string;
};

export type InboundMessageStatus = 'routed' | 'unrecognized' | 'rejected' | 'dismissed';

export type InboundMessageView = {
  id: string;
  triggerId: string | null;
  triggerName: string | null;
  from: string;
  subject: string;
  body: string;
  receivedAt: string;
  status: InboundMessageStatus;
  routingReason: string | null;
  runId: string | null;
  processName: string | null;
};

export const startInboundInputSchema = z.object({ processId: z.uuid() });

// ---------------------------------------------------------------------------
// Assistant
// ---------------------------------------------------------------------------

export const assistantMessageInputSchema = z.object({ text: z.string().trim().min(1).max(20_000) });

/** Something the assistant created or changed, shown in the chat with a link. */
export type AssistantChange = {
  kind: 'skill' | 'script' | 'process' | 'memory';
  action: 'created' | 'updated';
  label: string;
  link?: string;
};

export type AssistantSession = { id: string; title: string; startedAt: string; updatedAt: string };

export type AssistantMessageView = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: { toolCallId: string; name: string; args: unknown; result?: unknown }[];
  changes: AssistantChange[];
  error?: string;
  createdAt: string;
};
