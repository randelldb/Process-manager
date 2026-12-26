import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, MessageCircleQuestion, Send, ShieldCheck, X } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import type { HumanRequestView } from '@pm/shared';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText } from '@/lib/api';

/** Answer form for an open question or approval, shown on the run page. */
export function HumanRequestForm({
  request,
  stepName,
}: {
  request: HumanRequestView;
  stepName?: string;
}) {
  const [answer, setAnswer] = useState('');
  const queryClient = useQueryClient();
  const submit = useMutation({
    mutationFn: (decision?: 'approved' | 'rejected') =>
      api.post(`/human-requests/${request.id}/answer`, {
        answer,
        ...(decision ? { decision } : {}),
      }),
    onSuccess: () => {
      toast.success('Answer sent; the run continues');
      queryClient.invalidateQueries({ queryKey: ['runs', request.runId] });
      queryClient.invalidateQueries({ queryKey: ['human-requests'] });
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const isApproval = request.kind === 'approval';
  return (
    <div className="rounded-lg border-2 border-amber-400 bg-amber-50 p-4 dark:border-amber-700 dark:bg-amber-950/40">
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
        {isApproval ? (
          <ShieldCheck className="size-4 shrink-0" />
        ) : (
          <MessageCircleQuestion className="size-4 shrink-0" />
        )}
        {isApproval
          ? `Approval needed${stepName ? ` for step “${stepName}”` : ''}`
          : 'The agent has a question'}
      </div>
      {isApproval ? (
        <>
          <p className="mb-1 text-xs text-muted-foreground">Result of the step:</p>
          <div className="mb-3 max-h-96 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-background p-3 text-sm">
            {request.question}
          </div>
        </>
      ) : (
        <p className="mb-3 whitespace-pre-wrap wrap-anywhere text-sm">{request.question}</p>
      )}
      <Textarea
        rows={3}
        value={answer}
        placeholder={isApproval ? 'Optional comment for the next steps' : 'Your answer'}
        onChange={(e) => setAnswer(e.target.value)}
        className="bg-background"
      />
      <div className="mt-3 flex gap-2">
        {isApproval ? (
          <>
            <Button onClick={() => submit.mutate('approved')} disabled={submit.isPending}>
              <Check className="size-4" /> Approve
            </Button>
            <Button
              variant="destructive"
              onClick={() => submit.mutate('rejected')}
              disabled={submit.isPending}
            >
              <X className="size-4" /> Reject
            </Button>
          </>
        ) : (
          <Button
            onClick={() => submit.mutate(undefined)}
            disabled={submit.isPending || !answer.trim()}
          >
            <Send className="size-4" /> Send answer
          </Button>
        )}
      </div>
    </div>
  );
}
