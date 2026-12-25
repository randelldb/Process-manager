import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { type Db, humanRequests, processes, runEvents, runs, runSteps } from '@pm/db';
import type { ProcessSnapshot } from '@pm/engine';
import {
  type HumanRequestView,
  type RunDetail,
  type RunEventView,
  type RunSummary,
  withDependencies,
} from '@pm/shared';
import { badRequest, notFound } from './errors.ts';
import type { ProcessesService } from './processes.ts';

const summaryColumns = {
  id: runs.id,
  processId: runs.processId,
  processName: processes.name,
  status: runs.status,
  error: runs.error,
  inputTokens: runs.inputTokens,
  outputTokens: runs.outputTokens,
  toolCalls: runs.toolCalls,
  cost: runs.cost,
  createdAt: runs.createdAt,
  startedAt: runs.startedAt,
  finishedAt: runs.finishedAt,
  inboundMessageId: runs.inboundMessageId,
};

export class RunsService {
  constructor(
    private readonly db: Db,
    private readonly processes: ProcessesService,
    /** Called after a run is queued, so the worker picks it up. */
    private readonly onQueued: (runId: string) => void,
  ) {}

  create(
    processId: string,
    input: string,
    opts: { inboundMessageId?: string; restartedFromRunId?: string } = {},
  ): RunSummary {
    const process = this.processes.get(processId);
    if (process.steps.length === 0) throw badRequest('The process has no steps');
    const snapshot: ProcessSnapshot = {
      id: process.id,
      name: process.name,
      description: process.description,
      steps: process.steps,
    };
    const id = crypto.randomUUID();
    this.db.transaction((tx) => {
      tx.insert(runs)
        .values({
          id,
          processId,
          input,
          processSnapshot: snapshot,
          inboundMessageId: opts.inboundMessageId ?? null,
          restartedFromRunId: opts.restartedFromRunId ?? null,
        })
        .run();
      process.steps.forEach((s, order) =>
        tx.insert(runSteps).values({ runId: id, stepId: s.id, order, name: s.name }).run(),
      );
    });
    this.onQueued(id);
    return this.summary(id);
  }

  /** Starts a new run with the same input (and the current version of the process). */
  restart(runId: string): RunSummary {
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) throw notFound('Run');
    return this.create(run.processId, run.input, {
      inboundMessageId: run.inboundMessageId ?? undefined,
      restartedFromRunId: run.id,
    });
  }

  summary(id: string): RunSummary {
    const row = this.db
      .select(summaryColumns)
      .from(runs)
      .innerJoin(processes, eq(processes.id, runs.processId))
      .where(eq(runs.id, id))
      .get();
    if (!row) throw notFound('Run');
    return row;
  }

  list(opts: { processId?: string; limit?: number } = {}): RunSummary[] {
    return this.db
      .select(summaryColumns)
      .from(runs)
      .innerJoin(processes, eq(processes.id, runs.processId))
      .where(opts.processId ? eq(runs.processId, opts.processId) : undefined)
      .orderBy(desc(runs.createdAt))
      .limit(opts.limit ?? 200)
      .all();
  }

  detail(id: string): RunDetail {
    const run = this.db.select().from(runs).where(eq(runs.id, id)).get();
    if (!run) throw notFound('Run');
    const steps = this.db
      .select()
      .from(runSteps)
      .where(eq(runSteps.runId, id))
      .orderBy(asc(runSteps.order))
      .all();
    const snapshot = run.processSnapshot as ProcessSnapshot;
    const dependsOn = new Map(withDependencies(snapshot.steps).map((s) => [s.id, s.dependsOn]));
    const requests = this.db
      .select()
      .from(humanRequests)
      .where(eq(humanRequests.runId, id))
      .orderBy(asc(humanRequests.createdAt))
      .all();
    return {
      ...this.summary(id),
      input: run.input,
      currentStepId: run.currentStepId,
      restartedFromRunId: run.restartedFromRunId,
      steps: steps.map((s) => ({
        id: s.id,
        stepId: s.stepId,
        order: s.order,
        name: s.name,
        dependsOn: dependsOn.get(s.stepId) ?? [],
        status: s.status,
        output: s.output,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        cost: s.cost,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
      })),
      humanRequests: requests.map(toHumanRequestView),
    };
  }

  events(runId: string, afterId = 0): RunEventView[] {
    return this.db
      .select({
        id: runEvents.id,
        runStepId: runEvents.runStepId,
        type: runEvents.type,
        payload: runEvents.payload,
        createdAt: runEvents.createdAt,
      })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), gt(runEvents.id, afterId)))
      .orderBy(asc(runEvents.id))
      .all() as RunEventView[];
  }

  queuedIds(): string[] {
    return this.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.status, 'queued'))
      .orderBy(asc(runs.createdAt))
      .all()
      .map((r) => r.id);
  }
}

export function toHumanRequestView(r: typeof humanRequests.$inferSelect): HumanRequestView {
  return {
    id: r.id,
    runId: r.runId,
    runStepId: r.runStepId,
    kind: r.kind,
    question: r.question,
    answer: r.answer,
    decision: r.decision,
    createdAt: r.createdAt,
    answeredAt: r.answeredAt,
  };
}
