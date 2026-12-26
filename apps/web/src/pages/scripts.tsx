import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import type { ProcessSummary, Script, ScriptSummary } from '@pm/shared';
import { CodeEditor, languageForFile } from '@/components/code-editor';
import { ConfirmButton } from '@/components/confirm-button';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText, validationText } from '@/lib/api';

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export function ScriptsPage() {
  const scripts = useQuery({
    queryKey: ['scripts'],
    queryFn: () => api.get<ScriptSummary[]>('/scripts'),
  });
  const groups = new Map<string, ScriptSummary[]>();
  for (const s of scripts.data ?? [])
    groups.set(s.scopeLabel, [...(groups.get(s.scopeLabel) ?? []), s]);

  return (
    <Page
      title="Scripts"
      description="Global scripts are available to every process; process scripts only to their process."
      actions={
        <Button asChild>
          <Link to="/scripts/new">
            <Plus className="size-4" /> New script
          </Link>
        </Button>
      }
    >
      {scripts.isPending ? (
        <Skeleton className="h-40" />
      ) : scripts.isError ? (
        <ErrorState error={scripts.error} />
      ) : scripts.data.length === 0 ? (
        <EmptyState title="No scripts yet">
          Scripts live in /data/scripts/global/ and /data/scripts/&lt;process-id&gt;/.
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-6">
          {[...groups].map(([label, items]) => (
            <section key={label}>
              <h2 className="mb-2 text-sm font-medium text-muted-foreground">{label}</h2>
              <ul className="divide-y rounded-lg border">
                {items.map((s) => (
                  <li key={`${s.scope}/${s.name}`}>
                    <Link
                      to={`/scripts/${s.scope}/${encodeURIComponent(s.name)}`}
                      className="flex flex-col gap-0.5 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 hover:bg-muted/50"
                    >
                      <span className="min-w-0 font-mono text-sm break-all">{s.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatSize(s.size)} · {new Date(s.updatedAt).toLocaleString()}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </Page>
  );
}

export function ScriptEditorPage() {
  const params = useParams();
  const [search] = useSearchParams();
  const isNew = !params.name;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const processes = useQuery({
    queryKey: ['processes'],
    queryFn: () => api.get<ProcessSummary[]>('/processes'),
  });
  const script = useQuery({
    queryKey: ['scripts', params.scope, params.name],
    queryFn: () => api.get<Script>(`/scripts/${params.scope}/${encodeURIComponent(params.name!)}`),
    enabled: !isNew,
  });
  const [form, setForm] = useState({
    scope: search.get('scope') ?? 'global',
    name: '',
    content: '#!/usr/bin/env bash\nset -euo pipefail\n\n',
  });
  useEffect(() => {
    if (script.data)
      setForm({ scope: script.data.scope, name: script.data.name, content: script.data.content });
  }, [script.data]);

  const save = useMutation({
    mutationFn: () =>
      isNew
        ? api.post<Script>('/scripts', form)
        : api.put<Script>(`/scripts/${params.scope}/${encodeURIComponent(params.name!)}`, {
            content: form.content,
          }),
    onSuccess: (saved) => {
      toast.success('Script saved');
      queryClient.invalidateQueries({ queryKey: ['scripts'] });
      if (isNew)
        navigate(`/scripts/${saved.scope}/${encodeURIComponent(saved.name)}`, { replace: true });
    },
    onError: (err) => toast.error(validationText(err)),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/scripts/${params.scope}/${encodeURIComponent(params.name!)}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['scripts'] });
      navigate('/scripts');
    },
    onError: (err) => toast.error(errorText(err)),
  });

  if (!isNew && script.isPending)
    return (
      <Page title="Script">
        <Skeleton className="h-96" />
      </Page>
    );
  if (!isNew && script.isError)
    return (
      <Page title="Script">
        <ErrorState error={script.error} />
      </Page>
    );

  const path = `/data/scripts/${form.scope}/${form.name || '<name>'}`;
  return (
    <Page
      title={isNew ? 'New script' : form.name}
      description={isNew ? path : `${script.data?.scopeLabel} · ${path}`}
      actions={
        <>
          {!isNew ? (
            <ConfirmButton title={`Delete ${params.name}?`} onConfirm={() => remove.mutateAsync()}>
              <Trash2 className="size-4" /> Delete
            </ConfirmButton>
          ) : null}
          <Button onClick={() => save.mutate()} disabled={save.isPending || !form.name}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {isNew ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label>Available to</Label>
              <Select value={form.scope} onValueChange={(scope) => setForm({ ...form, scope })}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="global">All processes (global)</SelectItem>
                  {processes.data?.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      Only {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="script-name">File name</Label>
              <Input
                id="script-name"
                className="font-mono"
                placeholder="check_catalogue.py"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
          </div>
        ) : null}
        <CodeEditor
          language={languageForFile(form.name)}
          value={form.content}
          onChange={(content) => setForm((f) => ({ ...f, content }))}
          minHeight="460px"
        />
        <p className="text-xs text-muted-foreground">
          Scripts are saved as executable files. Start them with a shebang line (for example{' '}
          <code>#!/usr/bin/env python3</code>).
        </p>
      </div>
    </Page>
  );
}
