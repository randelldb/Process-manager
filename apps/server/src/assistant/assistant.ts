import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assistantMessages, type Db } from '@pm/db';
import type { ChatMessage, Engine, StreamEvent, TurnTool } from '@pm/engine';
import {
  type AssistantChange,
  type AssistantMessageView,
  type AssistantSession,
  processInputSchema,
  scriptFileNameSchema,
  scriptScopeSchema,
  skillInputSchema,
  stepInputSchema,
  toolRegistry,
} from '@pm/shared';
import { HttpError } from '../services/errors.ts';
import type { Services } from '../app.ts';
import type { MemoryService } from './memory.ts';

type StoredAssistantContent = {
  text: string;
  tools: { toolCallId: string; name: string; args: unknown; result?: unknown }[];
  changes: AssistantChange[];
  error?: string;
  /** The model messages of this turn, replayed as history in later turns. */
  model: ChatMessage[];
};
type StoredUserContent = { text: string };

export type AssistantEvent =
  | StreamEvent
  | { type: 'change'; change: AssistantChange }
  | { type: 'done'; messageId: string }
  | { type: 'error'; message: string };

const SYSTEM_PROMPT = `You are the builder assistant of Process Manager, a self-hosted app in which AI agents carry out processes: workflows made of steps, started by an incoming e-mail or by hand.

You help the administrator build and change:
- Skills: reusable instructions in the Agent Skills format (a name, a description that says what the skill does and when to use it, and markdown instructions). Skill names use lowercase letters, digits and hyphens.
- Scripts: files the agent can run with the run_script tool. Scope "global" (all processes) or a process id (that process only). Start scripts with a shebang (#!/usr/bin/env python3, #!/usr/bin/env bash, ...). Python 3, Node.js, bash, curl, git and jq are available. Scripts get the secrets linked to the process as environment variables.
- Processes: a name, a description (the router reads it to match incoming e-mail, so say clearly which requests the process handles), enabled, linked secrets (by name) and ordered steps. Each step has a name, instructions, skills (names; empty means the agent chooses a skill itself), tools (ids; complete_step is always available) and requireHuman (the run pauses after the step for the human to approve or reject), and after (indexes of earlier steps in the list that must finish first; omit it to run after the previous step). Steps form a flow from top to bottom: steps with the same "after" run at the same time, and a step listing several indexes waits for all of them. read_process shows each step's dependsOn (step ids); when you save, express them as "after" indexes into the new list.

How runs work: a step starts when the steps it comes after are done. A step that comes after exactly one step continues that step's conversation, so it sees the trigger input and everything done along its path. Steps on other paths run separately. A step that comes after several steps starts fresh and gets the results of all steps before it. Use steps that run at the same time for independent work (for example researching two topics), not for work that needs another step's result. A step ends when the agent calls complete_step with its output. The agent can ask the human with ask_human if the step allows it. Write step instructions that say what to do, what to produce, and what to do after a rejection where that matters.

Rules:
- You cannot start runs, run commands or see secret values. Do not pretend you did.
- Before you answer questions about this installation or its conventions, search your memory (memory_search). Store durable facts you learn (conventions, preferences of the administrator, where things are, how to change things) with memory_write, so you remember them in later chats. Keep memory/index.md short and list other memory files there.
- Look at what exists (list_* / read_*) before you create something similar. Prefer reusing skills.
- Make the change with the tools, then summarise in a few lines what you created or changed. Be concise.`;

const MAX_STEPS = 25;

function asToolError(err: unknown) {
  if (err instanceof HttpError)
    return { error: err.message, ...(err.details ? { details: err.details } : {}) };
  throw err;
}

/** Assistant input for processes: secrets by name instead of id. */
const assistantProcessSchema = processInputSchema.omit({ secretIds: true, steps: true }).extend({
  secrets: z.array(z.string()).default([]).describe('Names of secrets to link'),
  steps: z
    .array(
      stepInputSchema
        .omit({ id: true })
        .extend({ id: z.string().optional().describe('Existing step id, to keep it') }),
    )
    .min(1),
});

export class AssistantService {
  private busy = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly services: Services,
    private readonly memory: MemoryService,
    private readonly engine: Pick<Engine, 'chat'>,
  ) {}

  sessions(): AssistantSession[] {
    const rows = this.db.all<{
      sessionId: string;
      startedAt: string;
      updatedAt: string;
      title: string | null;
    }>(sql`
      SELECT session_id AS sessionId, MIN(created_at) AS startedAt, MAX(created_at) AS updatedAt,
        (SELECT json_extract(content, '$.text') FROM assistant_messages f
          WHERE f.session_id = m.session_id AND f.role = 'user' ORDER BY f.created_at LIMIT 1) AS title
      FROM assistant_messages m GROUP BY session_id ORDER BY updatedAt DESC LIMIT 100`);
    return rows.map((r) => ({
      id: r.sessionId,
      title: (r.title ?? 'New chat').slice(0, 80),
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
    }));
  }

  messages(sessionId: string): AssistantMessageView[] {
    return this.db
      .select()
      .from(assistantMessages)
      .where(eq(assistantMessages.sessionId, sessionId))
      .orderBy(asc(assistantMessages.createdAt))
      .all()
      .map((m) => {
        const c = m.content as StoredAssistantContent & StoredUserContent;
        return {
          id: m.id,
          role: m.role,
          text: c.text ?? '',
          tools:
            m.role === 'assistant'
              ? (c.tools ?? []).map(({ toolCallId, name, args, result }) => ({
                  toolCallId,
                  name,
                  args,
                  result,
                }))
              : [],
          changes: m.role === 'assistant' ? (c.changes ?? []) : [],
          error: c.error,
          createdAt: m.createdAt,
        };
      });
  }

  private history(sessionId: string): ChatMessage[] {
    const rows = this.db
      .select()
      .from(assistantMessages)
      .where(eq(assistantMessages.sessionId, sessionId))
      .orderBy(asc(assistantMessages.createdAt))
      .all();
    return rows.flatMap((r): ChatMessage[] =>
      r.role === 'user'
        ? [{ role: 'user', content: (r.content as StoredUserContent).text }]
        : ((r.content as StoredAssistantContent).model ?? []),
    );
  }

  /** Handles one user message and streams the reply. */
  async send(
    sessionId: string,
    text: string,
    onEvent: (e: AssistantEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.busy.has(sessionId))
      throw new HttpError(409, 'The assistant is still answering in this chat');
    const connection = this.services.settings.llmConnection();
    if (!connection)
      throw new HttpError(400, 'The AI provider is not configured (Settings → AI provider).');
    this.busy.add(sessionId);
    const content: StoredAssistantContent = { text: '', tools: [], changes: [], model: [] };
    try {
      const history = this.history(sessionId);
      // created_at has millisecond precision; keep the user message strictly first.
      this.db
        .insert(assistantMessages)
        .values({ sessionId, role: 'user', content: { text } })
        .run();
      const system = `${SYSTEM_PROMPT}\n\n# Your memory (memory/index.md)\n${await this.memory.index()}`;
      const tools = this.tools((change) => {
        content.changes.push(change);
        onEvent({ type: 'change', change });
      });
      try {
        const result = await this.engine.chat({
          connection,
          system,
          messages: [...history, { role: 'user', content: text }],
          tools,
          maxSteps: MAX_STEPS,
          signal,
          onEvent: (e) => {
            if (e.type === 'text') content.text += e.delta;
            else if (e.type === 'tool_call')
              content.tools.push({ toolCallId: e.toolCallId, name: e.toolName, args: e.args });
            else {
              const t = content.tools.find((x) => x.toolCallId === e.toolCallId);
              if (t) t.result = e.result;
            }
            onEvent(e);
          },
        });
        content.model = result.messages;
      } catch (err) {
        content.error = err instanceof Error ? err.message : String(err);
        // Keep the visible text in the history so the next turn has context.
        content.model = content.text ? [{ role: 'assistant', content: content.text }] : [];
        onEvent({ type: 'error', message: content.error });
      }
      const row = this.db
        .insert(assistantMessages)
        .values({
          sessionId,
          role: 'assistant',
          content,
          createdAt: new Date(Date.now() + 1).toISOString(),
        })
        .returning()
        .get();
      onEvent({ type: 'done', messageId: row.id });
    } finally {
      this.busy.delete(sessionId);
    }
  }

  deleteSession(sessionId: string) {
    this.db
      .delete(assistantMessages)
      .where(and(eq(assistantMessages.sessionId, sessionId)))
      .run();
  }

  /** The assistant's tools. They go through the same services (and validation) as the API. */
  private tools(onChange: (c: AssistantChange) => void): Record<string, TurnTool> {
    const { skills, scripts, processes, secrets } = this.services;
    const tool = <S extends z.ZodObject>(
      description: string,
      input: S,
      run: (i: z.infer<S>) => Promise<unknown> | unknown,
    ): TurnTool => ({
      description,
      input,
      execute: async (raw) => {
        try {
          return await run(input.parse(raw));
        } catch (err) {
          if (err instanceof z.ZodError) return { error: 'Invalid input', details: err.issues };
          return asToolError(err);
        }
      },
    });

    const secretIdsByName = (names: string[]) => {
      const all = secrets.list();
      const missing = names.filter((n) => !all.some((s) => s.name === n));
      if (missing.length)
        throw new HttpError(
          400,
          `Unknown secrets: ${missing.join(', ')}. Ask the administrator to add them in Settings.`,
        );
      return all.filter((s) => names.includes(s.name)).map((s) => s.id);
    };
    const processView = (id: string) => {
      const p = processes.get(id);
      const names = secrets
        .list()
        .filter((s) => p.secretIds.includes(s.id))
        .map((s) => s.name);
      const { secretIds: _ids, ...rest } = p;
      return { ...rest, secrets: names };
    };

    return {
      list_skills: tool('List all skills (name and description).', z.object({}), () =>
        skills.list(),
      ),
      read_skill: tool(
        'Read a skill: description, instructions and extra files.',
        z.object({ name: z.string() }),
        (i) => skills.get(i.name),
      ),
      create_skill: tool('Create a skill.', skillInputSchema, async (i) => {
        const s = await skills.create(i);
        onChange({ kind: 'skill', action: 'created', label: s.name, link: `/skills/${s.name}` });
        return { created: s.name };
      }),
      update_skill: tool(
        'Replace the description and instructions of an existing skill.',
        skillInputSchema,
        async (i) => {
          const s = await skills.update(i.name, { description: i.description, body: i.body });
          onChange({ kind: 'skill', action: 'updated', label: s.name, link: `/skills/${s.name}` });
          return { updated: s.name };
        },
      ),
      list_scripts: tool(
        'List scripts. Scope "global" or a process id; omit for all.',
        z.object({ scope: scriptScopeSchema.optional() }),
        (i) => scripts.list(i.scope ? [i.scope] : undefined),
      ),
      read_script: tool(
        'Read a script.',
        z.object({ scope: scriptScopeSchema, name: scriptFileNameSchema }),
        (i) => scripts.get(i.scope, i.name),
      ),
      create_script: tool(
        'Create a script. Scope "global" or a process id.',
        z.object({ scope: scriptScopeSchema, name: scriptFileNameSchema, content: z.string() }),
        async (i) => {
          const s = await scripts.create(i);
          onChange({
            kind: 'script',
            action: 'created',
            label: `${s.scopeLabel}/${s.name}`,
            link: `/scripts/${s.scope}/${encodeURIComponent(s.name)}`,
          });
          return { created: `${s.scope}/${s.name}` };
        },
      ),
      update_script: tool(
        'Replace the content of a script.',
        z.object({ scope: scriptScopeSchema, name: scriptFileNameSchema, content: z.string() }),
        async (i) => {
          const s = await scripts.update(i.scope, i.name, i.content);
          onChange({
            kind: 'script',
            action: 'updated',
            label: `${s.scopeLabel}/${s.name}`,
            link: `/scripts/${s.scope}/${encodeURIComponent(s.name)}`,
          });
          return { updated: `${s.scope}/${s.name}` };
        },
      ),
      list_processes: tool('List all processes.', z.object({}), () => processes.list()),
      read_process: tool(
        'Read a process with its steps and linked secret names.',
        z.object({ id: z.string() }),
        (i) => processView(i.id),
      ),
      create_process: tool(
        'Create a process with its steps (in order).',
        assistantProcessSchema,
        async (i) => {
          const { secrets: names, ...rest } = i;
          const p = await processes.create(
            processInputSchema.parse({
              ...rest,
              secretIds: secretIdsByName(names),
              steps: rest.steps.map(({ id: _id, ...s }) => s),
            }),
          );
          onChange({
            kind: 'process',
            action: 'created',
            label: p.name,
            link: `/processes/${p.id}`,
          });
          return { created: p.id, steps: p.steps.map((s) => ({ id: s.id, name: s.name })) };
        },
      ),
      update_process: tool(
        'Replace a process and its full step list. Pass existing step ids to keep those steps; steps left out are deleted. Read the process first.',
        assistantProcessSchema.extend({ id: z.string() }),
        async (i) => {
          const { secrets: names, id, ...rest } = i;
          const p = await processes.update(
            id,
            processInputSchema.parse({ ...rest, secretIds: secretIdsByName(names) }),
          );
          onChange({
            kind: 'process',
            action: 'updated',
            label: p.name,
            link: `/processes/${p.id}`,
          });
          return { updated: p.id, steps: p.steps.map((s) => ({ id: s.id, name: s.name })) };
        },
      ),
      list_secret_names: tool(
        'List the names of the secrets (values are never shown).',
        z.object({}),
        () => secrets.list().map((s) => s.name),
      ),
      list_tools: tool('List the tool ids that steps can use.', z.object({}), () =>
        toolRegistry.map((t) => ({
          id: t.id,
          description: t.description,
          ...(t.alwaysOn ? { alwaysOn: true } : {}),
        })),
      ),
      memory_search: tool(
        'Search your memory files (full text).',
        z.object({ query: z.string().min(1) }),
        (i) => {
          const hits = this.memory.search(i.query);
          return hits.length ? hits : { results: [], note: 'Nothing found.' };
        },
      ),
      memory_read: tool(
        'Read a memory file, e.g. index.md.',
        z.object({ path: z.string() }),
        async (i) => ({ path: i.path, content: await this.memory.read(i.path) }),
      ),
      memory_write: tool(
        'Write a memory file (markdown). mode "append" adds to the end, "replace" overwrites. Use short, factual notes.',
        z.object({
          path: z.string().describe('e.g. conventions.md or processes/software-approval.md'),
          content: z.string().min(1),
          mode: z.enum(['replace', 'append']).default('append'),
        }),
        async (i) => {
          const path = await this.memory.write(i.path, i.content, i.mode);
          onChange({ kind: 'memory', action: 'updated', label: path });
          return { saved: path };
        },
      ),
    };
  }
}
