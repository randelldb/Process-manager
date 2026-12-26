import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import type { Skill, SkillSummary } from '@pm/shared';
import { CodeEditor } from '@/components/code-editor';
import { ConfirmButton } from '@/components/confirm-button';
import { EmptyState, ErrorState, Page } from '@/components/page';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText, validationText } from '@/lib/api';

export function SkillsPage() {
  const skills = useQuery({
    queryKey: ['skills'],
    queryFn: () => api.get<SkillSummary[]>('/skills'),
  });
  return (
    <Page
      title="Skills"
      description="Reusable instructions in /data/skills/<name>/SKILL.md, shared by all processes."
      actions={
        <Button asChild>
          <Link to="/skills/new">
            <Plus className="size-4" /> New skill
          </Link>
        </Button>
      }
    >
      {skills.isPending ? (
        <Skeleton className="h-40" />
      ) : skills.isError ? (
        <ErrorState error={skills.error} />
      ) : skills.data.length === 0 ? (
        <EmptyState title="No skills yet">
          Create one here, ask the assistant, or place a SKILL.md in /data/skills/&lt;name&gt;/.
        </EmptyState>
      ) : (
        <ul className="divide-y rounded-lg border">
          {skills.data.map((s) => (
            <li key={s.name}>
              <Link to={`/skills/${s.name}`} className="block px-4 py-3 hover:bg-muted/50">
                <div className="flex items-center gap-2 font-mono text-sm font-medium">
                  <span className="min-w-0 break-all">{s.name}</span>
                  {s.error ? (
                    <AlertTriangle className="size-4 shrink-0 text-amber-500 dark:text-amber-400" />
                  ) : null}
                </div>
                <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground">
                  {s.error ? (
                    <span className="text-amber-600 dark:text-amber-400">{s.error}. </span>
                  ) : null}
                  {s.description}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}

export function SkillEditorPage() {
  const { name } = useParams();
  const isNew = !name;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const skill = useQuery({
    queryKey: ['skills', name],
    queryFn: () => api.get<Skill>(`/skills/${name}`),
    enabled: !isNew,
  });
  const [form, setForm] = useState({ name: '', description: '', body: '' });
  useEffect(() => {
    if (skill.data)
      setForm({
        name: skill.data.name,
        description: skill.data.description,
        body: skill.data.body,
      });
  }, [skill.data]);

  const save = useMutation({
    mutationFn: () =>
      isNew
        ? api.post<Skill>('/skills', form)
        : api.put<Skill>(`/skills/${name}`, { description: form.description, body: form.body }),
    onSuccess: (saved) => {
      toast.success('Skill saved');
      queryClient.invalidateQueries({ queryKey: ['skills'] });
      if (isNew) navigate(`/skills/${saved.name}`, { replace: true });
    },
    onError: (err) => toast.error(validationText(err)),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/skills/${name}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['skills'] });
      navigate('/skills');
    },
    onError: (err) => toast.error(errorText(err)),
  });

  if (!isNew && skill.isPending)
    return (
      <Page title="Skill">
        <Skeleton className="h-96" />
      </Page>
    );
  if (!isNew && skill.isError)
    return (
      <Page title="Skill">
        <ErrorState error={skill.error} />
      </Page>
    );

  return (
    <Page
      title={isNew ? 'New skill' : form.name}
      description={
        isNew ? 'Saved as /data/skills/<name>/SKILL.md' : `/data/skills/${name}/SKILL.md`
      }
      actions={
        <>
          {!isNew ? (
            <ConfirmButton
              title={`Delete skill ${name}?`}
              description="The skill folder is removed from disk. Steps that use it will fail validation."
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
      {skill.data?.error ? (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          This SKILL.md has a problem: {skill.data.error}. Saving rewrites the frontmatter.
        </div>
      ) : null}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-name">Name</Label>
          <Input
            id="skill-name"
            className="font-mono"
            value={form.name}
            disabled={!isNew}
            placeholder="check-licence"
            onChange={(e) =>
              setForm({ ...form, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })
            }
          />
          <p className="text-xs text-muted-foreground">
            Lowercase letters, digits and hyphens. Cannot be changed later.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-description">Description</Label>
          <Textarea
            id="skill-description"
            rows={2}
            value={form.description}
            placeholder="What the skill does and when to use it. The agent sees this when it chooses a skill."
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Instructions (markdown)</Label>
          <CodeEditor
            language="markdown"
            value={form.body}
            onChange={(body) => setForm((f) => ({ ...f, body }))}
            minHeight="420px"
          />
        </div>
        {skill.data?.files.length ? (
          <div className="text-sm">
            <p className="font-medium">Other files in this skill</p>
            <ul className="mt-1 list-inside list-disc font-mono text-xs break-all text-muted-foreground">
              {skill.data.files.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Page>
  );
}
