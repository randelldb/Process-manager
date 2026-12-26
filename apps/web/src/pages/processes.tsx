import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import type {
  Process,
  ProcessInput,
  ProcessSummary,
  ScriptSummary,
  SecretSummary,
  SkillSummary,
  ToolInfo,
} from '@pm/shared';
import { ConfirmButton } from '@/components/confirm-button';
import { FlowGraph } from '@/components/flow-graph';
import { RunNowButton } from '@/components/run-now';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { type DraftStep, StepPanel } from '@/components/step-panel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText, validationText } from '@/lib/api';
import { addBelow, addBeside, connect, disconnect, removeStep, toAfterIndexes } from '@/lib/flow';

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
                  <span className="min-w-0 wrap-anywhere">{p.name}</span>
                  {!p.enabled ? <Badge variant="outline">disabled</Badge> : null}
                  <span className="ml-auto shrink-0 text-xs font-normal text-muted-foreground">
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

/** The draft keeps its steps in a valid order: every step after the steps it runs after. */
type Draft = Omit<ProcessInput, 'steps'> & { steps: DraftStep[] };

const newStep = (): DraftStep => ({
  key: crypto.randomUUID(),
  name: '',
  instructions: '',
  skills: [],
  tools: [],
  requireHuman: false,
  dependsOn: [],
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
      dependsOn: s.dependsOn,
    })),
  };
}

function toInput(d: Draft): ProcessInput {
  return {
    ...d,
    steps: toAfterIndexes(d.steps).map(
      ({ step: { key: _key, dependsOn: _deps, ...s }, after }) => ({
        ...s,
        after,
      }),
    ),
  };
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
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  useEffect(() => {
    if (process.data) setDraft(toDraft(process.data));
  }, [process.data]);

  // Graph callbacks read the latest draft through a ref, so they can stay stable.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const setSteps = useCallback(
    (steps: DraftStep[]) => setDraft({ ...draftRef.current, steps }),
    [],
  );
  const onAddBelow = useCallback(
    (key: string) => {
      const step = newStep();
      setSteps(addBelow(draftRef.current.steps, key, step));
      setSelectedKey(step.key);
    },
    [setSteps],
  );
  const onAddBeside = useCallback(
    (key: string, side: 'left' | 'right') => {
      const step = newStep();
      setSteps(addBeside(draftRef.current.steps, key, side, step));
      setSelectedKey(step.key);
    },
    [setSteps],
  );
  const onConnect = useCallback(
    (source: string, target: string) => {
      const result = connect(draftRef.current.steps, source, target);
      if (result.ok) setSteps(result.steps);
      else toast.error(result.reason);
    },
    [setSteps],
  );
  const onDisconnect = useCallback(
    (source: string, target: string) =>
      setSteps(disconnect(draftRef.current.steps, source, target)),
    [setSteps],
  );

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
  const selectedIndex = draft.steps.findIndex((s) => s.key === selectedKey);
  const selected = selectedIndex === -1 ? undefined : draft.steps[selectedIndex];
  const addStartStep = () => {
    const step = newStep();
    setDraft((d) => ({ ...d, steps: [step, ...d.steps] }));
    setSelectedKey(step.key);
  };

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
                    <label
                      key={s.id}
                      className="flex min-w-0 items-center gap-2 font-mono text-sm break-all"
                    >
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
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-sm font-medium">Steps</h2>
              <p className="text-xs text-muted-foreground lg:hidden">
                Tap a step to edit it, to add a step after or beside it, or to choose which steps it
                waits for.
              </p>
              <p className="hidden text-xs text-muted-foreground lg:block">
                Click a step to edit it. Use + below a step to add the next step, + beside it for a
                step that runs at the same time. Drag from the dot under a step to another step to
                make it wait; select a line and press Delete to remove it.
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={addStartStep}>
              <Plus className="size-4" /> Start step
            </Button>
          </div>
          <Card className="relative flex h-[60svh] min-h-80 flex-row sm:h-[600px] gap-0 overflow-hidden py-0">
            <div className="min-w-0 flex-1">
              <FlowGraph
                editable
                steps={draft.steps.map((s, i) => ({
                  key: s.key,
                  name: s.name,
                  dependsOn: s.dependsOn,
                  number: i + 1,
                  requireHuman: s.requireHuman,
                }))}
                selectedKey={selectedKey}
                onSelect={setSelectedKey}
                onAddBelow={onAddBelow}
                onAddBeside={onAddBeside}
                onConnect={onConnect}
                onDisconnect={onDisconnect}
              />
            </div>
            {selected ? (
              <aside
                key={selected.key}
                className="fixed inset-0 z-40 h-dvh bg-background shadow-xl duration-200 animate-in slide-in-from-right motion-reduce:animate-none sm:absolute sm:inset-y-0 sm:right-0 sm:left-auto sm:z-10 sm:h-auto sm:w-full sm:max-w-md sm:border-l lg:static lg:w-[420px] lg:shadow-none"
              >
                <StepPanel
                  step={selected}
                  number={selectedIndex + 1}
                  steps={draft.steps}
                  skills={skills.data}
                  tools={tools.data}
                  canDelete={draft.steps.length > 1}
                  onChange={(patch) => updateStep(selected.key, patch)}
                  onRemoveDependency={(dep) => onDisconnect(dep, selected.key)}
                  onAddDependency={(dep) => onConnect(dep, selected.key)}
                  onAddBelow={() => onAddBelow(selected.key)}
                  onAddBeside={() => onAddBeside(selected.key, 'right')}
                  onSelect={setSelectedKey}
                  onDelete={() => {
                    setSteps(removeStep(draft.steps, selected.key));
                    setSelectedKey(null);
                  }}
                  onClose={() => setSelectedKey(null)}
                />
              </aside>
            ) : null}
          </Card>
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
                        className="font-mono text-sm break-all underline-offset-4 hover:underline"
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
