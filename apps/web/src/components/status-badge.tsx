import type { RunStatus, RunStepStatus } from '@pm/shared';
import { cn } from '@/lib/utils';

const styles: Record<RunStatus | RunStepStatus, string> = {
  queued: 'bg-muted text-muted-foreground',
  pending: 'bg-muted text-muted-foreground',
  running: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200',
  waiting_for_human: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  done: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  failed: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
};

const labels: Record<RunStatus | RunStepStatus, string> = {
  queued: 'queued',
  pending: 'pending',
  running: 'running',
  waiting_for_human: 'waiting for you',
  done: 'done',
  failed: 'failed',
};

export function StatusBadge({
  status,
  className,
}: {
  status: RunStatus | RunStepStatus;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
        styles[status],
        className,
      )}
    >
      {status === 'running' ? (
        <span className="size-1.5 animate-pulse rounded-full bg-current" />
      ) : null}
      {labels[status]}
    </span>
  );
}
