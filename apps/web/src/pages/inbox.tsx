import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Play, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import type {
  InboundMessageStatus,
  InboundMessageView,
  ProcessSummary,
  RunSummary,
} from '@pm/shared';
import { ActionRequired } from '@/components/action-required';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText } from '@/lib/api';
import { cn } from '@/lib/utils';

const statusStyle: Record<InboundMessageStatus, string> = {
  routed: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  unrecognized: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  rejected: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
  dismissed: 'bg-muted text-muted-foreground',
};

export function InboxPage() {
  const messages = useQuery({
    queryKey: ['inbound'],
    queryFn: () => api.get<InboundMessageView[]>('/inbound'),
    refetchInterval: 5000,
  });
  const [filter, setFilter] = useState<'all' | InboundMessageStatus>('all');
  const list = (messages.data ?? []).filter((m) => filter === 'all' || m.status === filter);
  const unrecognized = messages.data?.filter((m) => m.status === 'unrecognized').length ?? 0;

  return (
    <Page title="Inbox" description="Requests that need your attention and incoming e-mail.">
      <div className="flex flex-col gap-8">
        <section>
          <h2 className="mb-2 text-sm font-medium">Action required</h2>
          <ActionRequired />
        </section>
        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium">
              Incoming e-mail{' '}
              {unrecognized ? (
                <span className="text-amber-600 dark:text-amber-400">
                  · {unrecognized} not recognized
                </span>
              ) : null}
            </h2>
            <div className="flex flex-wrap gap-1">
              {(['all', 'unrecognized', 'routed', 'rejected', 'dismissed'] as const).map((s) => (
                <Button
                  key={s}
                  size="sm"
                  variant={filter === s ? 'secondary' : 'ghost'}
                  onClick={() => setFilter(s)}
                >
                  {s}
                </Button>
              ))}
            </div>
          </div>
          {messages.isPending ? (
            <Skeleton className="h-32" />
          ) : messages.isError ? (
            <ErrorState error={messages.error} />
          ) : list.length === 0 ? (
            <EmptyState title="No messages">
              Configure a mailbox in{' '}
              <Link className="underline" to="/settings">
                Settings → E-mail triggers
              </Link>
              .
            </EmptyState>
          ) : (
            <ul className="divide-y rounded-lg border">
              {list.map((m) => (
                <MessageRow key={m.id} message={m} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </Page>
  );
}

function MessageRow({ message: m }: { message: InboundMessageView }) {
  const [open, setOpen] = useState(m.status === 'unrecognized');
  const [processId, setProcessId] = useState('');
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const processes = useQuery({
    queryKey: ['processes'],
    queryFn: () => api.get<ProcessSummary[]>('/processes'),
    enabled: open && m.status === 'unrecognized',
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['inbound'] });
  const start = useMutation({
    mutationFn: () => api.post<RunSummary>(`/inbound/${m.id}/start`, { processId }),
    onSuccess: (run) => {
      refresh();
      navigate(`/runs/${run.id}`);
    },
    onError: (err) => toast.error(errorText(err)),
  });
  const dismiss = useMutation({
    mutationFn: () => api.post(`/inbound/${m.id}/dismiss`),
    onSuccess: refresh,
    onError: (err) => toast.error(errorText(err)),
  });

  return (
    <li>
      <button
        className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-muted/50"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          className={cn('mt-0.5 size-4 shrink-0 transition-transform', open && 'rotate-90')}
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{m.subject || '(no subject)'}</p>
          <p className="truncate text-xs text-muted-foreground">
            {m.from} · {new Date(m.receivedAt).toLocaleString()}
            {m.triggerName ? ` · ${m.triggerName}` : ''}
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
            statusStyle[m.status],
          )}
        >
          {m.status}
        </span>
      </button>
      {open ? (
        <div className="flex flex-col gap-3 border-t bg-muted/20 px-4 py-3 sm:pl-11">
          {m.routingReason ? (
            <p className="text-xs text-muted-foreground">Routing: {m.routingReason}</p>
          ) : null}
          {m.runId ? (
            <p className="text-sm">
              Started{' '}
              <Link className="underline" to={`/runs/${m.runId}`}>
                a run of {m.processName ?? 'a process'}
              </Link>
              .
            </p>
          ) : null}
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-3 text-sm">
            {m.body || '(empty)'}
          </pre>
          {m.status === 'unrecognized' ? (
            <div className="flex flex-wrap items-center gap-2">
              <Select value={processId} onValueChange={setProcessId}>
                <SelectTrigger className="w-full sm:w-64">
                  <SelectValue placeholder="Choose a process" />
                </SelectTrigger>
                <SelectContent>
                  {processes.data?.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                disabled={!processId || start.isPending}
                onClick={() => start.mutate()}
              >
                <Play className="size-4" /> Start run
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={dismiss.isPending}
                onClick={() => dismiss.mutate()}
              >
                <X className="size-4" /> Dismiss
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
