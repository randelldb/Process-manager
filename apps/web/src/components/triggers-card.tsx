import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import type { EmailTrigger, EmailTriggerInput } from '@pm/shared';
import { ConfirmButton } from '@/components/confirm-button';
import { EmptyState, ErrorState } from '@/components/page';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText, validationText } from '@/lib/api';
import { cn } from '@/lib/utils';

type Form = Omit<EmailTriggerInput, 'port' | 'allowlist' | 'password'> & {
  port: string;
  allowlist: string;
  password: string;
};

const emptyForm = (): Form => ({
  name: 'Mailbox',
  enabled: true,
  host: '',
  port: '993',
  secure: true,
  username: '',
  password: '',
  folder: 'INBOX',
  allowlist: '',
});

const toForm = (t: EmailTrigger): Form => ({
  name: t.name,
  enabled: t.enabled,
  host: t.host,
  port: String(t.port),
  secure: t.secure,
  username: t.username,
  password: '',
  folder: t.folder,
  allowlist: t.allowlist.join('\n'),
});

function StatusDot({ trigger }: { trigger: EmailTrigger }) {
  const s = trigger.status.state;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere">
      <span
        className={cn(
          'size-2 shrink-0 rounded-full',
          s === 'connected'
            ? 'bg-emerald-500'
            : s === 'error'
              ? 'bg-red-500'
              : s === 'disabled'
                ? 'bg-muted-foreground/40'
                : 'bg-amber-500',
        )}
      />
      {s === 'error' ? `error: ${trigger.status.error}` : s}
    </span>
  );
}

export function TriggersCard() {
  const queryClient = useQueryClient();
  const triggers = useQuery({
    queryKey: ['triggers'],
    queryFn: () => api.get<EmailTrigger[]>('/triggers'),
    refetchInterval: 5000,
  });
  const [editing, setEditing] = useState<{ id?: string; form: Form } | null>(null);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['triggers'] });

  const save = useMutation({
    mutationFn: () => {
      const f = editing!.form;
      const body: EmailTriggerInput = {
        name: f.name,
        enabled: f.enabled,
        host: f.host,
        port: Number(f.port),
        secure: f.secure,
        username: f.username,
        folder: f.folder,
        allowlist: f.allowlist
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        ...(f.password ? { password: f.password } : {}),
      };
      return editing!.id ? api.put(`/triggers/${editing!.id}`, body) : api.post('/triggers', body);
    },
    onSuccess: () => {
      toast.success('Trigger saved');
      setEditing(null);
      invalidate();
    },
    onError: (err) => toast.error(validationText(err)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/triggers/${id}`),
    onSuccess: invalidate,
    onError: (err) => toast.error(errorText(err)),
  });

  const set = (patch: Partial<Form>) =>
    setEditing((e) => (e ? { ...e, form: { ...e.form, ...patch } } : e));
  const f = editing?.form;

  return (
    <Card>
      <CardHeader className="flex flex-col items-start justify-between gap-4 space-y-0 sm:flex-row">
        <div>
          <CardTitle>E-mail triggers</CardTitle>
          <CardDescription className="mt-1.5">
            New mail in these mailboxes (IMAP) is routed to a process. Only mail from the allowlist
            is processed.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => setEditing({ form: emptyForm() })}>
          <Plus className="size-4" /> Add mailbox
        </Button>
      </CardHeader>
      <CardContent>
        {triggers.isError ? <ErrorState error={triggers.error} /> : null}
        {triggers.data?.length === 0 ? <EmptyState title="No mailbox configured" /> : null}
        {triggers.data?.length ? (
          <ul className="divide-y rounded-md border">
            {triggers.data.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1 basis-full sm:basis-0">
                  <p className="text-sm font-medium">{t.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {t.username} @ {t.host}:{t.port} · {t.folder} · allowlist:{' '}
                    {t.allowlist.length ? t.allowlist.join(', ') : 'empty (all mail is rejected)'}
                  </p>
                </div>
                <div className="min-w-0 flex-1 sm:flex-initial">
                  <StatusDot trigger={t} />
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Edit"
                  onClick={() => setEditing({ id: t.id, form: toForm(t) })}
                >
                  <Pencil className="size-4" />
                </Button>
                <ConfirmButton
                  title={`Delete ${t.name}?`}
                  variant="ghost"
                  size="icon"
                  onConfirm={() => remove.mutateAsync(t.id)}
                >
                  <Trash2 className="size-4" />
                </ConfirmButton>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing?.id ? 'Edit mailbox' : 'Add mailbox'}</DialogTitle>
          </DialogHeader>
          {f ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <Label>Name</Label>
                <Input value={f.name} onChange={(e) => set({ name: e.target.value })} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>IMAP host</Label>
                <Input
                  value={f.host}
                  placeholder="imap.example.com"
                  onChange={(e) => set({ host: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Port</Label>
                <Input
                  inputMode="numeric"
                  value={f.port}
                  onChange={(e) => set({ port: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Username</Label>
                <Input
                  autoComplete="off"
                  value={f.username}
                  onChange={(e) => set({ username: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Password {editing?.id ? '(leave empty to keep)' : ''}</Label>
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={f.password}
                  onChange={(e) => set({ password: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Folder</Label>
                <Input value={f.folder} onChange={(e) => set({ folder: e.target.value })} />
              </div>
              <div className="flex flex-col justify-end gap-2 pb-1 text-sm">
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={f.secure}
                    onCheckedChange={(v) => set({ secure: v === true })}
                  />{' '}
                  TLS (port 993)
                </label>
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={f.enabled}
                    onCheckedChange={(v) => set({ enabled: v === true })}
                  />{' '}
                  Enabled
                </label>
              </div>
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <Label>Allowed senders</Label>
                <Textarea
                  rows={3}
                  value={f.allowlist}
                  placeholder={'company.com\nalice@partner.com'}
                  onChange={(e) => set({ allowlist: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  One per line: an address, or a domain for everyone at that domain. Mail from other
                  senders is rejected.
                </p>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button onClick={() => save.mutate()} disabled={save.isPending}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
