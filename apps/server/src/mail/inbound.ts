import { and, desc, eq } from 'drizzle-orm';
import { simpleParser } from 'mailparser';
import { type Db, inboundMessages, processes, runs, triggers } from '@pm/db';
import type { RoutingDecision, RoutableMessage, RoutableProcess } from '@pm/engine';
import type { InboundMessageView } from '@pm/shared';
import { logger } from '../logger.ts';
import { badRequest, notFound } from '../services/errors.ts';
import type { ProcessesService } from '../services/processes.ts';
import type { RunsService } from '../services/runs.ts';
import type { SettingsService } from '../services/settings.ts';
import { senderAllowed } from '../services/triggers.ts';

const MAX_BODY = 100_000;

export type ParsedMail = {
  messageId: string | null;
  from: string;
  fromAddress: string;
  to: string;
  subject: string;
  date: Date;
  body: string;
};

/** Parses a raw RFC 822 message. */
export async function parseMail(raw: Buffer | string): Promise<ParsedMail> {
  const mail = await simpleParser(raw);
  const fromAddress = mail.from?.value[0]?.address ?? '';
  const to = Array.isArray(mail.to) ? mail.to.map((t) => t.text).join(', ') : (mail.to?.text ?? '');
  const html = typeof mail.html === 'string' ? mail.html : '';
  const body = (mail.text ?? htmlToText(html)).trim();
  return {
    messageId: mail.messageId ?? null,
    from: mail.from?.text ?? fromAddress,
    fromAddress,
    to,
    subject: mail.subject ?? '',
    date: mail.date ?? new Date(),
    body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n[truncated]` : body,
  };
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n');
}

/** The trigger input given to the agent for an e-mail. */
export function mailToRunInput(m: {
  from: string;
  subject: string;
  body: string;
  receivedAt: string;
  to?: string;
}) {
  return [
    `From: ${m.from}`,
    ...(m.to ? [`To: ${m.to}`] : []),
    `Subject: ${m.subject}`,
    `Date: ${m.receivedAt}`,
    '',
    m.body,
  ].join('\n');
}

export type Router = (
  message: RoutableMessage,
  processes: RoutableProcess[],
) => Promise<RoutingDecision>;

/** Stores incoming e-mail, applies the allowlist, routes it and starts runs. */
export class InboundService {
  constructor(
    private readonly db: Db,
    private readonly deps: {
      processes: ProcessesService;
      runs: RunsService;
      settings: SettingsService;
      route: Router;
    },
  ) {}

  /**
   * Handles one received message. Returns the stored message id, or undefined when this
   * message was already handled (same Message-ID for the same trigger).
   */
  async receive(
    triggerId: string,
    allowlist: string[],
    mail: ParsedMail,
  ): Promise<string | undefined> {
    if (mail.messageId) {
      const seen = this.db
        .select({ id: inboundMessages.id })
        .from(inboundMessages)
        .where(
          and(
            eq(inboundMessages.triggerId, triggerId),
            eq(inboundMessages.messageId, mail.messageId),
          ),
        )
        .get();
      if (seen) return undefined;
    }
    const allowed = senderAllowed(mail.fromAddress, allowlist);
    const row = this.db
      .insert(inboundMessages)
      .values({
        triggerId,
        messageId: mail.messageId,
        from: mail.from,
        subject: mail.subject,
        body: mail.body,
        receivedAt: mail.date.toISOString(),
        status: allowed ? 'unrecognized' : 'rejected',
        routingReason: allowed
          ? 'Routing…'
          : `Sender ${mail.fromAddress || '(unknown)'} is not on the allowlist`,
      })
      .returning()
      .get();
    logger.info({ inboundId: row.id, from: mail.fromAddress, allowed }, 'E-mail received');
    if (!allowed) return row.id;

    let decision: RoutingDecision;
    try {
      const connection = this.deps.settings.llmConnection();
      if (!connection) throw new Error('The AI provider is not configured');
      decision = await this.deps.route(
        { from: mail.from, subject: mail.subject, body: mail.body },
        this.deps.processes.listEnabled(),
      );
    } catch (err) {
      decision = {
        processId: null,
        reason: `Routing failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!decision.processId) {
      this.db
        .update(inboundMessages)
        .set({ status: 'unrecognized', routingReason: decision.reason })
        .where(eq(inboundMessages.id, row.id))
        .run();
      return row.id;
    }
    this.startRun(row.id, decision.processId, decision.reason);
    return row.id;
  }

  private startRun(inboundId: string, processId: string, reason: string) {
    const msg = this.db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.id, inboundId))
      .get()!;
    const run = this.deps.runs.create(processId, mailToRunInput(msg), {
      inboundMessageId: inboundId,
    });
    this.db
      .update(inboundMessages)
      .set({ status: 'routed', routingReason: reason, runId: run.id })
      .where(eq(inboundMessages.id, inboundId))
      .run();
    return run;
  }

  list(): InboundMessageView[] {
    return this.db
      .select({
        id: inboundMessages.id,
        triggerId: inboundMessages.triggerId,
        triggerName: triggers.name,
        from: inboundMessages.from,
        subject: inboundMessages.subject,
        body: inboundMessages.body,
        receivedAt: inboundMessages.receivedAt,
        status: inboundMessages.status,
        routingReason: inboundMessages.routingReason,
        runId: inboundMessages.runId,
        processName: processes.name,
      })
      .from(inboundMessages)
      .leftJoin(triggers, eq(triggers.id, inboundMessages.triggerId))
      .leftJoin(runs, eq(runs.id, inboundMessages.runId))
      .leftJoin(processes, eq(processes.id, runs.processId))
      .orderBy(desc(inboundMessages.receivedAt))
      .limit(500)
      .all();
  }

  /** Starts an unrecognized (or dismissed) message manually with the chosen process. */
  start(id: string, processId: string) {
    const msg = this.db.select().from(inboundMessages).where(eq(inboundMessages.id, id)).get();
    if (!msg) throw notFound('Message');
    if (msg.status !== 'unrecognized' && msg.status !== 'dismissed') {
      throw badRequest('Only unrecognized or dismissed messages can be started manually');
    }
    return this.startRun(id, processId, 'Started manually');
  }

  dismiss(id: string) {
    const msg = this.db.select().from(inboundMessages).where(eq(inboundMessages.id, id)).get();
    if (!msg) throw notFound('Message');
    if (msg.status !== 'unrecognized')
      throw badRequest('Only unrecognized messages can be dismissed');
    this.db
      .update(inboundMessages)
      .set({ status: 'dismissed' })
      .where(eq(inboundMessages.id, id))
      .run();
  }
}
