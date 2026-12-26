import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, RotateCcw, Wrench } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import {
  type HumanRequestView,
  type RunDetail,
  type RunEventView,
  type RunStepView,
  type RunSummary,
  stepLayers,
} from '@pm/shared';
import { FlowGraph } from '@/components/flow-graph';
import { HumanRequestForm } from '@/components/human-request-form';
import { ErrorState, Page } from '@/components/page';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText } from '@/lib/api';
import { formatCost, formatDuration, formatTime, formatTokens, isActive } from '@/lib/format';
import { useRunStream } from '@/lib/run-stream';
import { cn } from '@/lib/utils';

export function RunDetailPage() {
  const { id } = useParams() as { id: string };
  const navigate = useNavigate();
  const run = useQuery({
    queryKey: ['runs', id],
    queryFn: () => api.get<RunDetail>(`/runs/${id}`),
    // Safety net next to the live stream.
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.status) ? 5000 : false),
  });
  const { events, connected } = useRunStream(id, run.isSuccess);
  const restart = useMutation({
    mutationFn: () => api.post<RunSummary>(`/runs/${id}/restart`),
    onSuccess: (r) => {
      toast.success('New run started');
      navigate(`/runs/${r.id}`);
    },
    onError: (err) => toast.error(errorText(err)),
  });

  if (run.isPending)
    return (
      <Page title="Run">
        <Skeleton className="h-96" />
      </Page>
    );
  if (run.isError)
    return (
      <Page title="Run">
        <ErrorState error={run.error} />
      </Page>
    );
  const r = run.data;

  return (
    <Page
      title={r.processName}
      description={`Run ${r.id.slice(0, 8)} · started ${formatTime(r.startedAt ?? r.createdAt)}`}
      actions={
        <Button
          variant="outline"
          onClick={() => restart.mutate()}
          disabled={restart.isPending || isActive(r.status)}
        >
          <RotateCcw className="size-4" /> Restart run
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg sm:gap-x-6 border px-4 py-3 text-sm">
          <StatusBadge status={r.status} />
          <Stat label="Duration" value={formatDuration(r.startedAt, r.finishedAt)} />
          <Stat
            label="Tokens in / out"
            value={`${formatTokens(r.inputTokens)} / ${formatTokens(r.outputTokens)}`}
          />
          <Stat label="Tool calls" value={String(r.toolCalls)} />
          <Stat label="Cost" value={formatCost(r.cost)} />
          {isActive(r.status) ? (
            <span
              className={cn(
                'ml-auto text-xs',
                connected ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground',
              )}
            >
              {connected ? '● live' : 'connecting…'}
            </span>
          ) : null}
        </div>
        {r.restartedFromRunId ? (
          <p className="text-xs text-muted-foreground">
            Restart of{' '}
            <Link className="underline" to={`/runs/${r.restartedFromRunId}`}>
              run {r.restartedFromRunId.slice(0, 8)}
            </Link>
          </p>
        ) : null}
        {r.error ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm wrap-anywhere text-destructive">
            <strong>Run failed:</strong> {r.error}
          </div>
        ) : null}
        {r.humanRequests
          // A step can wait for you while other steps keep running.
          .filter((h) => !h.answeredAt && r.status !== 'done' && r.status !== 'failed')
          .map((h) => (
            <HumanRequestForm
              key={h.id}
              request={h}
              stepName={r.steps.find((s) => s.id === h.runStepId)?.name}
            />
          ))}
        <Collapsible title="Input">
          <pre className="whitespace-pre-wrap wrap-anywhere text-sm">{r.input}</pre>
        </Collapsible>
        {r.steps.length > 1 ? <RunFlow run={r} /> : null}
        {r.steps.map((step) => (
          <div key={step.id} id={`step-card-${step.stepId}`} className="scroll-mt-16">
            <StepCard
              requests={r.humanRequests.filter((h) => h.runStepId === step.id && h.answeredAt)}
              step={step}
              index={step.order}
              events={events.filter((e) => e.runStepId === step.id)}
              defaultOpen={step.status === 'running' || step.status === 'failed'}
            />
          </div>
        ))}
        <RunLevelEvents events={events.filter((e) => e.runStepId === null && e.type === 'error')} />
      </div>
    </Page>
  );
}

/** The steps of the run as a flow, coloured by status. Clicking a step scrolls to its card. */
function RunFlow({ run }: { run: RunDetail }) {
  const steps = run.steps.map((s) => ({
    key: s.stepId,
    name: s.name,
    dependsOn: s.dependsOn,
    number: s.order + 1,
    status: s.status,
  }));
  const rows =
    Math.max(...stepLayers(steps.map((s) => ({ id: s.key, dependsOn: s.dependsOn }))).values()) + 1;
  return (
    <Card className="py-0" style={{ height: Math.min(520, Math.max(220, rows * 136 + 72)) }}>
      <FlowGraph
        steps={steps}
        onSelect={(key) => {
          if (key)
            document.getElementById(`step-card-${key}`)?.scrollIntoView({ behavior: 'smooth' });
        }}
      />
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span>
      <span className="text-muted-foreground">{label}: </span>
      <span className="font-medium tabular-nums">{value}</span>
    </span>
  );
}

function Collapsible({
  title,
  children,
  defaultOpen = false,
  className,
}: {
  title: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cn('rounded-lg border', className)}>
      <button
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className={cn('size-4 shrink-0 transition-transform', open && 'rotate-90')} />
        {title}
      </button>
      {open ? <div className="border-t px-4 py-3">{children}</div> : null}
    </div>
  );
}

function StepCard({
  requests,
  step,
  index,
  events,
  defaultOpen,
}: {
  step: RunStepView;
  index: number;
  events: RunEventView[];
  defaultOpen: boolean;
  requests: HumanRequestView[];
}) {
  const [open, setOpen] = useState(defaultOpen);
  // Open the timeline when the step starts running (or fails) while you watch.
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  const items = useMemo(() => timeline(events), [events]);
  const toolCalls = items.filter((i) => i.kind === 'tool').length;
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="flex flex-row flex-wrap items-center gap-3 space-y-0 py-3">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
          {index + 1}
        </span>
        <span className="min-w-0 flex-1 font-medium wrap-anywhere sm:flex-initial">
          {step.name}
        </span>
        <StatusBadge status={step.status} />
        <span className="w-full text-xs text-muted-foreground tabular-nums sm:ml-auto sm:w-auto">
          {formatDuration(step.startedAt, step.finishedAt)} ·{' '}
          {formatTokens(step.inputTokens + step.outputTokens)} tokens · {formatCost(step.cost)}
        </span>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 border-t py-3">
        {step.output ? (
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Output</p>
            <div className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 text-sm">
              {step.output}
            </div>
          </div>
        ) : step.status === 'pending' ? (
          <p className="text-sm text-muted-foreground">Not started yet.</p>
        ) : null}
        {requests.map((h) => (
          <div
            key={h.id}
            className={cn(
              'rounded-md border px-3 py-2 text-sm wrap-anywhere',
              h.decision === 'rejected'
                ? 'border-destructive/40 bg-destructive/5'
                : 'border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40',
            )}
          >
            {h.kind === 'approval' ? (
              <span className="font-medium">
                {h.decision === 'approved' ? 'Approved by you' : 'Rejected by you'}
              </span>
            ) : (
              <span className="font-medium">You answered “{h.question}”</span>
            )}
            {h.answer ? <span className="whitespace-pre-wrap">: {h.answer}</span> : null}
          </div>
        ))}
        {items.length ? (
          <div>
            <button
              className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setOpen(!open)}
            >
              <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
              Timeline · {toolCalls} tool {toolCalls === 1 ? 'call' : 'calls'}
            </button>
            {open ? (
              <ol className="mt-2 flex flex-col gap-2">
                {items.map((item) => (
                  <TimelineItem key={item.key} item={item} />
                ))}
              </ol>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

type Item =
  | {
      kind: 'tool';
      key: string;
      name: string;
      args: unknown;
      result?: unknown;
      isError?: boolean;
      at: string;
    }
  | { kind: 'text'; key: string; role: string; label?: string; text: string; at: string }
  | { kind: 'error'; key: string; text: string; at: string }
  | { kind: 'human'; key: string; label: string; text: string; at: string };

function timeline(events: RunEventView[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Extract<Item, { kind: 'tool' }>>();
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.type === 'tool_call') {
      const item = {
        kind: 'tool' as const,
        key: `t${e.id}`,
        name: String(p.toolName),
        args: p.args,
        at: e.createdAt,
      };
      tools.set(String(p.toolCallId), item);
      items.push(item);
    } else if (e.type === 'tool_result') {
      const item = tools.get(String(p.toolCallId));
      if (item)
        Object.assign(item, {
          result: p.result,
          isError: p.isError === true || hasError(p.result),
        });
    } else if (e.type === 'message') {
      const label =
        p.kind === 'step_prompt'
          ? 'Step instructions'
          : p.kind === 'nudge'
            ? 'Reminder'
            : p.kind === 'human'
              ? 'Human'
              : undefined;
      items.push({
        kind: 'text',
        key: `m${e.id}`,
        role: String(p.role),
        label,
        text: String(p.text ?? ''),
        at: e.createdAt,
      });
    } else if (e.type === 'error') {
      items.push({ kind: 'error', key: `e${e.id}`, text: String(p.message), at: e.createdAt });
    } else if (e.type === 'human_question' || e.type === 'human_answer') {
      items.push({
        kind: 'human',
        key: `h${e.id}`,
        label:
          e.type === 'human_question'
            ? p.kind === 'approval'
              ? 'Approval requested'
              : 'Question to human'
            : p.kind === 'approval'
              ? 'Human decision'
              : 'Human answer',
        text:
          e.type === 'human_answer' && p.decision
            ? `${p.decision === 'approved' ? 'Approved' : 'Rejected'}${p.answer ? `: ${String(p.answer)}` : ''}`
            : String(p.question ?? p.answer ?? p.text ?? ''),
        at: e.createdAt,
      });
    }
  }
  return items;
}

const hasError = (v: unknown) => typeof v === 'object' && v !== null && 'error' in v;

function TimelineItem({ item }: { item: Item }) {
  const time = (
    <span className="shrink-0 text-[10px] text-muted-foreground">
      {new Date(item.at).toLocaleTimeString()}
    </span>
  );
  if (item.kind === 'tool') {
    return (
      <li>
        <Collapsible
          className={cn(item.isError && 'border-destructive/40')}
          title={
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-mono text-xs">{item.name}</span>
              <span className="min-w-0 truncate font-mono text-xs font-normal text-muted-foreground">
                {preview(item.args)}
              </span>
              <span className="ml-auto shrink-0">
                {item.result === undefined ? (
                  <span className="text-xs text-blue-600 dark:text-blue-400">running…</span>
                ) : item.isError ? (
                  <span className="text-xs text-destructive">error</span>
                ) : null}
              </span>
              {time}
            </span>
          }
        >
          <p className="mb-1 text-xs font-medium text-muted-foreground">Input</p>
          <Json value={item.args} />
          <p className="mb-1 mt-3 text-xs font-medium text-muted-foreground">Result</p>
          {item.result === undefined ? (
            <p className="text-xs text-muted-foreground">Waiting for result…</p>
          ) : (
            <Json value={item.result} />
          )}
        </Collapsible>
      </li>
    );
  }
  if (item.kind === 'error') {
    return (
      <li className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm wrap-anywhere text-destructive">
        {item.text}
      </li>
    );
  }
  if (item.kind === 'human') {
    return (
      <li className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm dark:border-amber-800 dark:bg-amber-950">
        <p className="text-xs font-medium">{item.label}</p>
        <p className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>
      </li>
    );
  }
  if (item.label) {
    return (
      <li>
        <Collapsible
          title={
            <span className="flex flex-1 items-center min-w-0 gap-2 text-xs text-muted-foreground">
              {item.label}
              <span className="ml-auto">{time}</span>
            </span>
          }
        >
          <pre className="whitespace-pre-wrap wrap-anywhere text-xs">{item.text}</pre>
        </Collapsible>
      </li>
    );
  }
  return (
    <li className="rounded-md bg-muted/40 p-2 text-sm">
      <div className="mb-0.5 flex items-center justify-between text-[10px] uppercase tracking-wide text-muted-foreground">
        agent {time}
      </div>
      <p className="whitespace-pre-wrap break-words">{item.text}</p>
    </li>
  );
}

function preview(v: unknown): string {
  const s = JSON.stringify(v);
  return s && s.length > 90 ? `${s.slice(0, 90)}…` : (s ?? '');
}

function Json({ value }: { value: unknown }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-xs">
      {text}
    </pre>
  );
}

function RunLevelEvents({ events }: { events: RunEventView[] }) {
  if (!events.length) return null;
  return (
    <ul className="flex flex-col gap-2">
      {events.map((e) => (
        <li
          key={e.id}
          className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive"
        >
          {String((e.payload as { message?: string }).message)}
        </li>
      ))}
    </ul>
  );
}
