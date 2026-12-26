import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import type { RunSummary } from '@pm/shared';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { StatusBadge } from '@/components/status-badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/lib/api';
import { formatCost, formatDuration, formatTime, formatTokens, isActive } from '@/lib/format';

export function RunsPage() {
  const navigate = useNavigate();
  const runs = useQuery({
    queryKey: ['runs'],
    queryFn: () => api.get<RunSummary[]>('/runs'),
    refetchInterval: (q) =>
      q.state.data?.some((r) => isActive(r.status) || r.status === 'waiting_for_human')
        ? 2000
        : 3000,
  });

  return (
    <Page title="Runs" description="Every execution of a process.">
      {runs.isPending ? (
        <Skeleton className="h-40" />
      ) : runs.isError ? (
        <ErrorState error={runs.error} />
      ) : runs.data.length === 0 ? (
        <EmptyState title="No runs yet">
          Open a process and click <strong>Run now</strong>, or send an e-mail to the configured
          mailbox.
        </EmptyState>
      ) : (
        <>
          <ul className="divide-y rounded-lg border md:hidden">
            {runs.data.map((r) => (
              <li key={r.id}>
                <Link to={`/runs/${r.id}`} className="block px-4 py-3 hover:bg-muted/50">
                  <div className="flex items-start justify-between gap-3">
                    <span className="min-w-0 text-sm font-medium wrap-anywhere">
                      {r.processName}
                    </span>
                    <StatusBadge status={r.status} className="shrink-0" />
                  </div>
                  {r.error ? (
                    <p className="mt-0.5 line-clamp-2 text-xs wrap-anywhere text-destructive">
                      {r.error}
                    </p>
                  ) : null}
                  <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                    {formatTime(r.startedAt ?? r.createdAt)} ·{' '}
                    {formatDuration(r.startedAt, r.finishedAt)} ·{' '}
                    {formatTokens(r.inputTokens + r.outputTokens)} tokens · cost{' '}
                    {formatCost(r.cost)}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Process</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.map((r) => (
                  <TableRow
                    key={r.id}
                    className="cursor-pointer"
                    onClick={() => navigate(`/runs/${r.id}`)}
                  >
                    <TableCell>
                      <StatusBadge status={r.status} />
                    </TableCell>
                    <TableCell>
                      <Link
                        to={`/runs/${r.id}`}
                        className="font-medium"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {r.processName}
                      </Link>
                      {r.error ? (
                        <p className="max-w-md truncate text-xs text-destructive">{r.error}</p>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatTime(r.startedAt ?? r.createdAt)}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatDuration(r.startedAt, r.finishedAt)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatTokens(r.inputTokens + r.outputTokens)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCost(r.cost)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </Page>
  );
}
