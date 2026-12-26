import { useMutation } from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { RunSummary } from '@pm/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { api, validationText } from '@/lib/api';

/** Starts a run with test input, as if it were an incoming e-mail. */
export function RunNowButton({ processId, disabled }: { processId: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('From: someone@example.com\nSubject: \n\n');
  const navigate = useNavigate();
  const start = useMutation({
    mutationFn: () => api.post<RunSummary>(`/processes/${processId}/run`, { input }),
    onSuccess: (run) => {
      setOpen(false);
      navigate(`/runs/${run.id}`);
    },
    onError: (err) => toast.error(validationText(err)),
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          <Play className="size-4" /> Run now
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Run now</DialogTitle>
          <DialogDescription>
            The text below is given to the agent as the trigger input, like an incoming e-mail.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={12}
          className="font-mono text-base md:text-sm"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={() => start.mutate()} disabled={start.isPending || !input.trim()}>
            <Play className="size-4" /> Start run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
