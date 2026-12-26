import { MessageCircleQuestion, ShieldCheck } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '@/components/page';
import { Skeleton } from '@/components/ui/skeleton';
import { useOpenHumanRequests } from '@/lib/human';

export function ActionRequired() {
  const requests = useOpenHumanRequests();
  if (requests.isPending) return <Skeleton className="h-24" />;
  if (requests.isError) return <ErrorState error={requests.error} />;
  if (requests.data.length === 0) return <EmptyState title="Nothing needs your attention" />;
  return (
    <ul className="divide-y rounded-lg border border-amber-300 dark:border-amber-800">
      {requests.data.map((r) => (
        <li key={r.id}>
          <Link to={`/runs/${r.runId}`} className="flex gap-3 px-4 py-3 hover:bg-muted/50">
            {r.kind === 'approval' ? (
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            ) : (
              <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            )}
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {r.kind === 'approval' ? 'Approval needed' : 'Question'} · {r.processName}
                {r.stepName ? (
                  <span className="font-normal text-muted-foreground"> · {r.stepName}</span>
                ) : null}
              </p>
              <p className="line-clamp-2 text-sm wrap-anywhere text-muted-foreground">
                {r.question}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {new Date(r.createdAt).toLocaleString()}
              </p>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
