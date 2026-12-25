import { and, asc, count, desc, eq, inArray } from 'drizzle-orm';
import { type Db, processes, processSecrets, secrets, steps } from '@pm/db';
import type { Process, ProcessInput, ProcessSummary, Step, ToolId } from '@pm/shared';
import { badRequest, notFound } from './errors.ts';
import type { ScriptsService } from './scripts.ts';
import type { SkillsService } from './skills.ts';

type StepRow = typeof steps.$inferSelect;

const toStep = (row: StepRow): Step => ({
  id: row.id,
  order: row.order,
  name: row.name,
  instructions: row.instructions,
  skills: row.skills,
  tools: row.tools as ToolId[],
  requireHuman: row.requireHuman,
  dependsOn: row.dependsOn,
});

/**
 * Processes and their steps. A save replaces the full step list: existing steps (by id) are
 * updated, new ones inserted, missing ones deleted. Used by the API and by the assistant.
 */
export class ProcessesService {
  constructor(
    private readonly db: Db,
    private readonly skills: SkillsService,
    private readonly scripts: ScriptsService,
  ) {}

  list(): ProcessSummary[] {
    const rows = this.db
      .select({
        id: processes.id,
        name: processes.name,
        description: processes.description,
        enabled: processes.enabled,
        updatedAt: processes.updatedAt,
        stepCount: count(steps.id),
      })
      .from(processes)
      .leftJoin(steps, eq(steps.processId, processes.id))
      .groupBy(processes.id)
      .orderBy(asc(processes.name))
      .all();
    return rows;
  }

  /** Enabled processes, for routing. */
  listEnabled(): { id: string; name: string; description: string }[] {
    return this.db
      .select({ id: processes.id, name: processes.name, description: processes.description })
      .from(processes)
      .where(eq(processes.enabled, true))
      .orderBy(desc(processes.updatedAt))
      .all();
  }

  name(id: string): string | undefined {
    return this.db
      .select({ name: processes.name })
      .from(processes)
      .where(eq(processes.id, id))
      .get()?.name;
  }

  get(id: string): Process {
    const row = this.db.select().from(processes).where(eq(processes.id, id)).get();
    if (!row) throw notFound('Process');
    const stepRows = this.db
      .select()
      .from(steps)
      .where(eq(steps.processId, id))
      .orderBy(asc(steps.order))
      .all();
    const links = this.db
      .select({ secretId: processSecrets.secretId })
      .from(processSecrets)
      .where(eq(processSecrets.processId, id))
      .all();
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      secretIds: links.map((l) => l.secretId),
      steps: stepRows.map(toStep),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private async validate(input: ProcessInput, processId?: string) {
    const problems: string[] = [];
    const skillNames = new Set(input.steps.flatMap((s) => s.skills));
    for (const name of skillNames) {
      if (!(await this.skills.exists(name))) problems.push(`Skill "${name}" does not exist`);
    }
    if (input.secretIds.length) {
      const found = this.db
        .select({ id: secrets.id })
        .from(secrets)
        .where(and(inArray(secrets.id, input.secretIds), eq(secrets.system, false)))
        .all();
      const ok = new Set(found.map((f) => f.id));
      for (const id of input.secretIds)
        if (!ok.has(id)) problems.push(`Secret ${id} does not exist`);
    }
    if (processId) {
      const own = new Set(
        this.db
          .select({ id: steps.id })
          .from(steps)
          .where(eq(steps.processId, processId))
          .all()
          .map((s) => s.id),
      );
      for (const s of input.steps)
        if (s.id && !own.has(s.id)) problems.push(`Step ${s.id} is not part of this process`);
    } else if (input.steps.some((s) => s.id)) {
      problems.push('New processes cannot reference existing step ids');
    }
    const ids = input.steps.map((s) => s.id).filter(Boolean);
    if (new Set(ids).size !== ids.length) problems.push('Duplicate step ids');
    // Dependencies point backwards only, so the graph has no cycles.
    input.steps.forEach((s, i) => {
      for (const a of s.after ?? []) {
        if (a >= i)
          problems.push(
            `Step ${i + 1} ("${s.name}") can only run after steps that come before it in the list`,
          );
      }
    });
    if (problems.length) throw badRequest(problems.join('. '), problems);
  }

  async create(input: ProcessInput): Promise<Process> {
    await this.validate(input);
    const id = crypto.randomUUID();
    this.db.transaction((tx) => {
      tx.insert(processes)
        .values({ id, name: input.name, description: input.description, enabled: input.enabled })
        .run();
      this.writeChildren(tx as unknown as Db, id, input);
    });
    return this.get(id);
  }

  async update(id: string, input: ProcessInput): Promise<Process> {
    if (!this.name(id)) throw notFound('Process');
    await this.validate(input, id);
    this.db.transaction((tx) => {
      tx.update(processes)
        .set({
          name: input.name,
          description: input.description,
          enabled: input.enabled,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(processes.id, id))
        .run();
      this.writeChildren(tx as unknown as Db, id, input);
    });
    return this.get(id);
  }

  private writeChildren(tx: Db, processId: string, input: ProcessInput) {
    tx.delete(processSecrets).where(eq(processSecrets.processId, processId)).run();
    for (const secretId of new Set(input.secretIds)) {
      tx.insert(processSecrets).values({ processId, secretId }).run();
    }
    const keep = input.steps.map((s) => s.id).filter((s): s is string => !!s);
    const existing = tx
      .select({ id: steps.id })
      .from(steps)
      .where(eq(steps.processId, processId))
      .all();
    for (const { id } of existing) {
      if (!keep.includes(id)) tx.delete(steps).where(eq(steps.id, id)).run();
    }
    // New steps get their id up front, so dependencies can refer to them.
    const stepIds = input.steps.map((s) => s.id ?? crypto.randomUUID());
    input.steps.forEach((s, order) => {
      const after = s.after ?? (order > 0 ? [order - 1] : []);
      const values = {
        processId,
        order,
        name: s.name,
        instructions: s.instructions,
        skills: [...new Set(s.skills)],
        tools: [...new Set(s.tools)],
        requireHuman: s.requireHuman,
        dependsOn: [...new Set(after)].map((a) => stepIds[a]!),
      };
      if (s.id) tx.update(steps).set(values).where(eq(steps.id, s.id)).run();
      else
        tx.insert(steps)
          .values({ ...values, id: stepIds[order]! })
          .run();
    });
  }

  async delete(id: string): Promise<void> {
    const result = this.db.delete(processes).where(eq(processes.id, id)).run();
    if (result.changes === 0) throw notFound('Process');
    await this.scripts.deleteScope(id);
  }
}
