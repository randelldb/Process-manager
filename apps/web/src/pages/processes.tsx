import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import type {
  Process,
  ProcessInput,
  ProcessSummary,
  ScriptSummary,
  SecretSummary,
  SkillSummary,
  StepInput,
  ToolId,
  ToolInfo,
} from '@pm/shared';
import { ConfirmButton } from '@/components/confirm-button';
import { RunNowButton } from '@/components/run-now';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText, validationText } from '@/lib/api';

export function ProcessesPage() {
  const processes = useQuery({
    queryKey: ['processes'],
    queryFn: () => api.get<ProcessSummary[]>('/processes'),
  });
  return (
    <Page
      title="Processes"
      description="Workflows the agent carries out, step by step. The description is used to route incoming e-mail."
      actions={
        <Button asChild>
          <Link to="/processes/new">
            <Plus className="size-4" /> New process
          </Link>
        </Button>
      }
    >
      {processes.isPending ? (
        <Skeleton className="h-40" />
      ) : processes.isError ? (
        <ErrorState error={processes.error} />
      ) : processes.data.length === 0 ? (
        <EmptyState title="No processes yet">
          Create one here or ask the assistant to set one up.
        </EmptyState>
      ) : (
        <ul className="divide-y rounded-lg border">
          {processes.data.map((p) => (
            <li key={p.id}>
              <Link to={`/processes/${p.id}`} className="block px-4 py-3 hover:bg-muted/50">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {p.name}
                  {!p.enabled ? <Badge variant="outline">disabled</Badge> : null}
                  <span className="ml-auto text-xs font-normal text-muted-foreground">
                    {p.stepCount} {p.stepCount === 1 ? 'step' : 'steps'}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground">
                  {p.description || 'No description'}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}

type DraftStep = StepInput & { key: string };
type Draft = Omit<ProcessInput, 'steps'> & { steps: DraftStep[] };

const newStep = (): DraftStep => ({
  key: crypto.randomUUID(),
  name: '',
  instructions: '',
  skills: [],
  tools: [],
  requireHuman: false,
});

const emptyDraft = (): Draft => ({
  name: '',
  description: '',
  enabled: true,
  secretIds: [],
  steps: [newStep()],
});

function toDraft(p: Process): Draft {
  return {
    name: p.name,
    description: p.description,
    enabled: p.enabled,
    secretIds: p.secretIds,
    steps: p.steps.map((s) => ({
      key: s.id,
      id: s.id,
      name: s.name,
      instructions: s.instructions,
      skills: s.skills,
      tools: s.tools,
      requireHuman: s.requireHuman,
    })),
  };
}

function toInput(d: Draft): ProcessInput {
  return { ...d, steps: d.steps.map(({ key: _key, ...s }) => s) };
}

const toggle = <T,>(list: T[], value: T, on: boolean) =>
  on ? [...new Set([...list, value])] : list.filter((v) => v !== value);

export function ProcessEditorPage() {
  const { id } = useParams();
  const isNew = !id;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const process = useQuery({
    queryKey: ['processes', id],
    queryFn: () => api.get<Process>(`/processes/${id}`),
    enabled: !isNew,
  });
  const skills = useQuery({
    queryKey: ['skills'],
    queryFn: () => api.get<SkillSummary[]>('/skills'),
  });
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => api.get<ToolInfo[]>('/tools') });
  const secrets = useQuery({
    queryKey: ['secrets'],
    queryFn: () => api.get<SecretSummary[]>('/secrets'),
  });
  const scripts = useQuery({
    queryKey: ['scripts', 'scope', id],
    queryFn: () => api.get<ScriptSummary[]>(`/scripts?scope=${id}`),
    enabled: !isNew,
  });
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  useEffect(() => {
    if (process.data) setDraft(toDraft(process.data));
  }, [process.data]);

  const save = useMutation({
    mutationFn: () =>
      isNew
        ? api.post<Process>('/processes', toInput(draft))
        : api.put<Process>(`/processes/${id}`, toInput(draft)),
    onSuccess: (saved) => {
      toast.success('Process saved');
      queryClient.invalidateQueries({ queryKey: ['processes'] });
      queryClient.setQueryData(['processes', saved.id], saved);
      setDraft(toDraft(saved));
      if (isNew) navigate(`/processes/${saved.id}`, { replace: true });
    },
    onError: (err) => toast.error(validationText(err)),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/processes/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['processes'] });
      navigate('/processes');
    },
    onError: (err) => toast.error(errorText(err)),
  });

  if (!isNew && process.isPending)
    return (
      <Page title="Process">
        <Skeleton className="h-96" />
      </Page>
    );
  if (!isNew && process.isError)
    return (
      <Page title="Process">
        <ErrorState error={process.error} />
      </Page>
    );

  const updateStep = (key: string, patch: Partial<DraftStep>) =>
    setDraft((d) => ({
      ...d,
      steps: d.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)),
    }));
  const moveStep = (index: number, delta: number) =>
    setDraft((d) => {
      const steps = [...d.steps];
      const [s] = steps.splice(index, 1);
      steps.splice(index + delta, 0, s!);
      return { ...d, steps };
    });
  const removeStep = (key: string) =>
    setDraft((d) => ({ ...d, steps: d.steps.filter((s) => s.key !== key) }));

  return (
    <Page
      title={isNew ? 'New process' : draft.name || 'Process'}
      actions={
        <>
          {!isNew ? <RunNowButton processId={id!} disabled={save.isPending} /> : null}
          {!isNew ? (
            <ConfirmButton
              title={`Delete ${draft.name}?`}
              description="The process, its steps, its scripts and its runs are deleted."
              onConfirm={() => remove.mutateAsync()}
            >
              <Trash2 className="size-4" /> Delete
            </ConfirmButton>
          ) : null}
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <Card>
          <CardContent className="flex flex-col gap-4 pt-6">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="process-name">Name</Label>
              <Input
                id="process-name"
                value={draft.name}
                placeholder="Software approval"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="process-description">Description</Label>
              <Textarea
                id="process-description"
                rows={3}
                value={draft.description}
                placeholder="When this process applies. The router reads this to match incoming e-mail."
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={draft.enabled}
                onCheckedChange={(v) => setDraft({ ...draft, enabled: v === true })}
              />
              Enabled (only enabled processes receive e-mail)
            </label>
            <div className="flex flex-col gap-1.5">
              <Label>Secrets available as environment variables</Label>
              {secrets.data?.length ? (
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {secrets.data.map((s) => (
                    <label key={s.id} className="flex items-center gap-2 font-mono text-sm">
                      <Checkbox
                        checked={draft.secretIds.includes(s.id)}
                        onCheckedChange={(v) =>
                          setDraft({
                            ...draft,
                            secretIds: toggle(draft.secretIds, s.id, v === true),
                          })
                        }
                      />
                      {s.name}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No secrets yet. Add them in{' '}
                  <Link className="underline" to="/settings">
                    Settings
                  </Link>
                  .
                </p>
              )}
            </div>
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3">
          <h2 className="text-sm font-medium">Steps</h2>
          {draft.steps.map((step, index) => (
            <Card key={step.key}>
              <CardHeader className="flex flex-row items-center gap-2 space-y-0">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
                  {index + 1}
                </span>
                <CardTitle className="flex-1 text-sm">{step.name || 'Untitled step'}</CardTitle>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Move up"
                  disabled={index === 0}
                  onClick={() => moveStep(index, -1)}
                >
                  <ArrowUp className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Move down"
                  disabled={index === draft.steps.length - 1}
                  onClick={() => moveStep(index, 1)}
                >
                  <ArrowDown className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Remove step"
                  disabled={draft.steps.length === 1}
                  onClick={() => removeStep(step.key)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label>Name</Label>
                  <Input
                    value={step.name}
                    placeholder="Research"
                    onChange={(e) => updateStep(step.key, { name: e.target.value })}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>Instructions</Label>
                  <Textarea
                    rows={4}
                    value={step.instructions}
                    placeholder="What the agent should do in this step."
                    onChange={(e) => updateStep(step.key, { instructions: e.target.value })}
                  />
                </div>
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label>Skills</Label>
                    <p className="text-xs text-muted-foreground">
                      None selected: the agent picks a skill itself.
                    </p>
                    <div className="flex max-h-44 flex-col gap-1.5 overflow-auto rounded-md border p-2">
                      {skills.data?.length ? (
                        skills.data.map((s) => (
                          <label
                            key={s.name}
                            className="flex items-start gap-2 text-sm"
                            title={s.description}
                          >
                            <Checkbox
                              className="mt-0.5"
                              checked={step.skills.includes(s.name)}
                              onCheckedChange={(v) =>
                                updateStep(step.key, {
                                  skills: toggle(step.skills, s.name, v === true),
                                })
                              }
                            />
                            <span className="font-mono">{s.name}</span>
                          </label>
                        ))
                      ) : (
                        <span className="text-sm text-muted-foreground">No skills yet.</span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Tools</Label>
                    <p className="text-xs text-muted-foreground">
                      Only selected tools are available in this step.
                    </p>
                    <div className="flex flex-col gap-1.5 rounded-md border p-2">
                      {tools.data?.map((t) => (
                        <label
                          key={t.id}
                          className="flex items-start gap-2 text-sm"
                          title={t.description}
                        >
                          <Checkbox
                            className="mt-0.5"
                            disabled={t.alwaysOn}
                            checked={t.alwaysOn || step.tools.includes(t.id)}
                            onCheckedChange={(v) =>
                              updateStep(step.key, {
                                tools: toggle<ToolId>(step.tools, t.id, v === true),
                              })
                            }
                          />
                          <span>
                            <span className="font-mono">{t.id}</span>
                            <span className="text-muted-foreground"> · {t.description}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={step.requireHuman}
                    onCheckedChange={(v) => updateStep(step.key, { requireHuman: v === true })}
                  />
                  Requires human approval after this step
                </label>
              </CardContent>
            </Card>
          ))}
          <div>
            <Button
              variant="outline"
              onClick={() => setDraft((d) => ({ ...d, steps: [...d.steps, newStep()] }))}
            >
              <Plus className="size-4" /> Add step
            </Button>
          </div>
        </div>

        {!isNew ? (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0">
              <CardTitle className="text-sm">Process scripts</CardTitle>
              <Button variant="outline" size="sm" asChild>
                <Link to={`/scripts/new?scope=${id}`}>
                  <Plus className="size-4" /> New script
                </Link>
              </Button>
            </CardHeader>
            <CardContent>
              {scripts.data?.length ? (
                <ul className="flex flex-col gap-1">
                  {scripts.data.map((s) => (
                    <li key={s.name}>
                      <Link
                        className="font-mono text-sm underline-offset-4 hover:underline"
                        to={`/scripts/${s.scope}/${encodeURIComponent(s.name)}`}
                      >
                        {s.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No process-specific scripts. Global scripts are always available.
                </p>
              )}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </Page>
  );
}
