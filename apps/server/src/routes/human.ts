import { and, asc, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { humanRequests, processes, runs, runSteps } from '@pm/db';
import { answerHumanRequestInputSchema, type OpenHumanRequest } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { HttpError } from '../services/errors.ts';
import { toHumanRequestView } from '../services/runs.ts';
import { body } from './util.ts';

export function humanRoutes({ db, engine, onRunQueued }: AppDeps) {
  return new Hono()
    .get('/', (c) => {
      const rows = db
        .select({ request: humanRequests, processName: processes.name, stepName: runSteps.name })
        .from(humanRequests)
        .innerJoin(runs, eq(runs.id, humanRequests.runId))
        .innerJoin(processes, eq(processes.id, runs.processId))
        .leftJoin(runSteps, eq(runSteps.id, humanRequests.runStepId))
        .where(and(isNull(humanRequests.answeredAt), eq(runs.status, 'waiting_for_human')))
        .orderBy(asc(humanRequests.createdAt))
        .all();
      return c.json<OpenHumanRequest[]>(
        rows.map((r) => ({
          ...toHumanRequestView(r.request),
          processName: r.processName,
          stepName: r.stepName,
        })),
      );
    })
    .post('/:id/answer', async (c) => {
      const input = await body(c, answerHumanRequestInputSchema);
      const result = engine.runs.answerHumanRequest(c.req.param('id'), input);
      if (!result.ok) {
        if (result.reason === 'not_found') throw new HttpError(404, 'Request not found');
        if (result.reason === 'already_answered')
          throw new HttpError(409, 'This request was already answered');
        throw new HttpError(400, 'Give an answer (questions) or a decision (approvals)');
      }
      onRunQueued(result.runId);
      return c.json({ ok: true, runId: result.runId });
    });
}
