import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import type { RunLimits, SecretSummary, Settings, TestConnectionResult } from '@pm/shared';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { TriggersCard } from '@/components/triggers-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText } from '@/lib/api';

export function SettingsPage() {
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<Settings>('/settings'),
  });

  return (
    <Page title="Settings" description="AI provider, tools, limits and secrets.">
      {settings.isPending ? (
        <Skeleton className="h-64" />
      ) : settings.isError ? (
        <ErrorState error={settings.error} />
      ) : (
        <div className="flex flex-col gap-6">
          <LlmCard settings={settings.data} />
          <SystemPromptCard settings={settings.data} />
          <WebSearchCard settings={settings.data} />
          <LimitsCard limits={settings.data.limits} />
          <TriggersCard />
          <SecretsCard />
        </div>
      )}
    </Page>
  );
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function useSave<T>(path: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => api.put(path, body),
    onSuccess: () => {
      toast.success('Saved');
      queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (err) => toast.error(errorText(err)),
  });
}

function LlmCard({ settings }: { settings: Settings }) {
  const [form, setForm] = useState({
    baseUrl: settings.llm.baseUrl,
    model: settings.llm.model,
    inputPricePerMillion: String(settings.llm.inputPricePerMillion),
    outputPricePerMillion: String(settings.llm.outputPricePerMillion),
    apiKey: '',
  });
  const save = useSave('/settings/llm');
  const test = useMutation({
    mutationFn: () => api.post<TestConnectionResult>('/settings/llm/test'),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    save.mutate(
      {
        baseUrl: form.baseUrl,
        model: form.model,
        inputPricePerMillion: Number(form.inputPricePerMillion) || 0,
        outputPricePerMillion: Number(form.outputPricePerMillion) || 0,
        apiKey: form.apiKey || undefined,
      },
      { onSuccess: () => setForm((f) => ({ ...f, apiKey: '' })) },
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>AI provider</CardTitle>
        <CardDescription>
          One OpenAI-compatible endpoint, for example Mistral (https://api.mistral.ai/v1).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          <Field label="Base URL">
            <Input
              value={form.baseUrl}
              placeholder="https://api.mistral.ai/v1"
              onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
            />
          </Field>
          <Field label="Model">
            <Input
              value={form.model}
              placeholder="mistral-medium-latest"
              onChange={(e) => setForm({ ...form, model: e.target.value })}
            />
          </Field>
          <Field
            label="API key"
            hint={
              settings.llm.hasApiKey
                ? 'A key is stored. Leave empty to keep it.'
                : 'No key stored yet.'
            }
          >
            <Input
              type="password"
              autoComplete="off"
              value={form.apiKey}
              placeholder={settings.llm.hasApiKey ? '••••••••' : ''}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Price / 1M input tokens">
              <Input
                inputMode="decimal"
                value={form.inputPricePerMillion}
                onChange={(e) => setForm({ ...form, inputPricePerMillion: e.target.value })}
              />
            </Field>
            <Field label="Price / 1M output tokens">
              <Input
                inputMode="decimal"
                value={form.outputPricePerMillion}
                onChange={(e) => setForm({ ...form, outputPricePerMillion: e.target.value })}
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={save.isPending}>
              Save
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={test.isPending}
              onClick={() => test.mutate()}
            >
              {test.isPending ? 'Testing…' : 'Test connection'}
            </Button>
            {test.data ? (
              test.data.ok ? (
                <span className="text-sm text-emerald-600 dark:text-emerald-400">
                  Connected. Reply: “{test.data.reply}”
                </span>
              ) : (
                <span className="text-sm text-destructive">{test.data.error}</span>
              )
            ) : test.isError ? (
              <span className="text-sm text-destructive">{errorText(test.error)}</span>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function SystemPromptCard({ settings }: { settings: Settings }) {
  const [value, setValue] = useState(settings.systemPrompt);
  const save = useSave('/settings/system-prompt');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Global system prompt</CardTitle>
        <CardDescription>Shared by every process run.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Textarea
          rows={8}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="font-mono text-base md:text-xs"
        />
        <div>
          <Button disabled={save.isPending} onClick={() => save.mutate({ systemPrompt: value })}>
            Save
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function WebSearchCard({ settings }: { settings: Settings }) {
  const [keyless, setKeyless] = useState(settings.webSearch.keyless);
  const [provider, setProvider] = useState(settings.webSearch.provider);
  const [apiKey, setApiKey] = useState('');
  const save = useSave('/settings/web-search');
  const ownProviderMissingKey = !keyless && !settings.webSearch.hasApiKey && !apiKey;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Web search</CardTitle>
        <CardDescription>Used by the web_search tool.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-start gap-3 rounded-lg border p-3">
          <Switch
            id="keyless-ring"
            checked={keyless}
            onCheckedChange={setKeyless}
            className="mt-0.5"
          />
          <div className="flex flex-col gap-1">
            <Label htmlFor="keyless-ring">Keyless ring (free, no API key)</Label>
            <p className="text-sm text-muted-foreground">
              Rotates over the free tiers of Exa, Parallel, Firecrawl and Keenable. When one is rate
              limited or unavailable, the search moves on to the next. Free tiers have no
              guarantees; for dependable search, turn this off and use your own provider.
            </p>
          </div>
        </div>
        {keyless ? null : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Provider">
              <Select value={provider} onValueChange={(v) => setProvider(v as typeof provider)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="tavily">Tavily</SelectItem>
                  <SelectItem value="brave">Brave Search</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field
              label="API key"
              hint={
                settings.webSearch.hasApiKey
                  ? 'A key is stored. Leave empty to keep it.'
                  : 'No key stored yet. Without a key, web search is off.'
              }
            >
              <Input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </Field>
          </div>
        )}
        <div className="flex items-center gap-3">
          <Button
            disabled={save.isPending}
            onClick={() =>
              save.mutate(
                { keyless, provider, apiKey: apiKey || undefined },
                { onSuccess: () => setApiKey('') },
              )
            }
          >
            Save
          </Button>
          {ownProviderMissingKey ? (
            <span className="text-sm text-amber-600 dark:text-amber-400">
              Enter an API key, or web search will not work.
            </span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function LimitsCard({ limits }: { limits: RunLimits }) {
  const [form, setForm] = useState({
    maxToolCalls: String(limits.maxToolCalls),
    maxTokens: String(limits.maxTokens),
  });
  const save = useSave('/settings/limits');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Run limits</CardTitle>
        <CardDescription>A run that goes over either limit is marked failed.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-2">
        <Field label="Max tool calls per run">
          <Input
            inputMode="numeric"
            value={form.maxToolCalls}
            onChange={(e) => setForm({ ...form, maxToolCalls: e.target.value })}
          />
        </Field>
        <Field label="Max tokens per run (input + output)">
          <Input
            inputMode="numeric"
            value={form.maxTokens}
            onChange={(e) => setForm({ ...form, maxTokens: e.target.value })}
          />
        </Field>
        <div className="sm:col-span-2">
          <Button
            disabled={save.isPending}
            onClick={() =>
              save.mutate({
                maxToolCalls: Number(form.maxToolCalls),
                maxTokens: Number(form.maxTokens),
              })
            }
          >
            Save
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function SecretsCard() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['secrets'],
    queryFn: () => api.get<SecretSummary[]>('/secrets'),
  });
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [newValue, setNewValue] = useState('');
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['secrets'] });

  const create = useMutation({
    mutationFn: () => api.post('/secrets', { name, value }),
    onSuccess: () => {
      setName('');
      setValue('');
      toast.success('Secret saved');
      invalidate();
    },
    onError: (err) => toast.error(errorText(err)),
  });
  const update = useMutation({
    mutationFn: (id: string) => api.put(`/secrets/${id}`, { value: newValue }),
    onSuccess: () => {
      setEditing(null);
      setNewValue('');
      toast.success('Secret updated');
      invalidate();
    },
    onError: (err) => toast.error(errorText(err)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/secrets/${id}`),
    onSuccess: invalidate,
    onError: (err) => toast.error(errorText(err)),
  });

  useEffect(() => setNewValue(''), [editing]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Secrets</CardTitle>
        <CardDescription>
          Encrypted at rest. Link secrets to a process; only linked secrets are passed to its
          commands as environment variables. Values can never be read back.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {list.isError ? <ErrorState error={list.error} /> : null}
        {list.data?.length === 0 ? <EmptyState title="No secrets yet" /> : null}
        {list.data?.length ? (
          <ul className="divide-y rounded-md border">
            {list.data.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <Badge
                  variant="secondary"
                  className="max-w-full shrink font-mono whitespace-normal break-all"
                >
                  {s.name}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  updated {new Date(s.updatedAt).toLocaleString()}
                </span>
                <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                  {editing === s.id ? (
                    <>
                      <Input
                        type="password"
                        autoComplete="off"
                        className="h-8 w-full sm:w-56"
                        placeholder="New value"
                        value={newValue}
                        onChange={(e) => setNewValue(e.target.value)}
                      />
                      <Button
                        size="sm"
                        disabled={!newValue || update.isPending}
                        onClick={() => update.mutate(s.id)}
                      >
                        Save
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => setEditing(s.id)}>
                      Replace value
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Delete ${s.name}`}
                    onClick={() => remove.mutate(s.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field label="Name">
            <Input
              className="font-mono sm:w-56"
              placeholder="GITHUB_TOKEN"
              value={name}
              onChange={(e) => setName(e.target.value.toUpperCase())}
            />
          </Field>
          <Field label="Value">
            <Input
              className="sm:w-72"
              type="password"
              autoComplete="off"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </Field>
          <Button type="submit" disabled={!name || !value || create.isPending}>
            Add secret
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
