import { Plus, Trash2, X } from 'lucide-react';
import type { SkillSummary, StepInput, ToolId, ToolInfo } from '@pm/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

/** A step while editing: `key` identifies it in the flow, `dependsOn` holds keys of other steps. */
export type DraftStep = Omit<StepInput, 'after'> & { key: string; dependsOn: string[] };

const toggle = <T,>(list: T[], value: T, on: boolean) =>
  on ? [...new Set([...list, value])] : list.filter((v) => v !== value);

/** The settings of one step, shown next to the flow when a step is selected. */
export function StepPanel({
  step,
  number,
  steps,
  skills,
  tools,
  canDelete,
  onChange,
  onRemoveDependency,
  onAddDependency,
  onAddBelow,
  onAddBeside,
  onSelect,
  onDelete,
  onClose,
}: {
  step: DraftStep;
  number: number;
  steps: DraftStep[];
  skills: SkillSummary[] | undefined;
  tools: ToolInfo[] | undefined;
  canDelete: boolean;
  onChange: (patch: Partial<DraftStep>) => void;
  onRemoveDependency: (key: string) => void;
  onAddDependency: (key: string) => void;
  onAddBelow: () => void;
  onAddBeside: () => void;
  onSelect: (key: string) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const byKey = new Map(steps.map((s, i) => [s.key, { step: s, number: i + 1 }]));
  const label = (key: string) => {
    const found = byKey.get(key);
    return found ? `${found.number}. ${found.step.name || 'Untitled step'}` : key;
  };
  const after = step.dependsOn.filter((k) => byKey.has(k));
  const candidates = steps.filter((s) => s.key !== step.key && !step.dependsOn.includes(s.key));
  const next = steps.filter((s) => s.dependsOn.includes(step.key));

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
          {number}
        </span>
        <h3 className="flex-1 truncate text-sm font-medium">{step.name || 'Untitled step'}</h3>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Delete step"
          title={canDelete ? 'Delete step' : 'A process needs at least one step'}
          disabled={!canDelete}
          onClick={onDelete}
        >
          <Trash2 className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="step-name">Name</Label>
          <Input
            id="step-name"
            value={step.name}
            placeholder="Research"
            autoFocus={!step.name}
            onChange={(e) => onChange({ name: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="step-instructions">Instructions</Label>
          <Textarea
            id="step-instructions"
            rows={6}
            value={step.instructions}
            placeholder="What the agent should do in this step."
            onChange={(e) => onChange({ instructions: e.target.value })}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Runs after</Label>
          {after.length ? (
            <div className="flex flex-wrap gap-1.5">
              {after.map((k) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1 rounded-full border bg-muted/50 py-0.5 pr-1 pl-2.5 text-xs"
                >
                  <button type="button" className="hover:underline" onClick={() => onSelect(k)}>
                    {label(k)}
                  </button>
                  <button
                    type="button"
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-destructive hover:text-white"
                    aria-label={`Do not wait for ${label(k)}`}
                    title="Remove this connection"
                    onClick={() => onRemoveDependency(k)}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Starts right away when the run starts.</p>
          )}
          {after.length > 1 ? (
            <p className="text-xs text-muted-foreground">
              Waits for all of these and gets their results.
            </p>
          ) : null}
          {/* Small screens: the graph's drag handles and + buttons are too small to use there. */}
          {candidates.length ? (
            <div className="lg:hidden">
              <Select value="" onValueChange={onAddDependency}>
                <SelectTrigger className="w-full" aria-label="Wait for another step">
                  <SelectValue placeholder="Wait for another step…" />
                </SelectTrigger>
                <SelectContent>
                  {candidates.map((s) => (
                    <SelectItem key={s.key} value={s.key}>
                      {label(s.key)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {next.length ? (
            <p className="text-xs text-muted-foreground">
              Then: {next.map((s) => label(s.key)).join(', ')}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Skills</Label>
          <p className="text-xs text-muted-foreground">
            None selected: the agent picks a skill itself.
          </p>
          <div className="flex max-h-44 flex-col gap-1.5 overflow-auto rounded-md border p-2">
            {skills?.length ? (
              skills.map((s) => (
                <label
                  key={s.name}
                  className="flex items-start gap-2 text-sm"
                  title={s.description}
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={step.skills.includes(s.name)}
                    onCheckedChange={(v) =>
                      onChange({ skills: toggle(step.skills, s.name, v === true) })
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
            {tools?.map((t) => (
              <label key={t.id} className="flex items-start gap-2 text-sm" title={t.description}>
                <Checkbox
                  className="mt-0.5"
                  disabled={t.alwaysOn}
                  checked={t.alwaysOn || step.tools.includes(t.id)}
                  onCheckedChange={(v) =>
                    onChange({ tools: toggle<ToolId>(step.tools, t.id, v === true) })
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
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={step.requireHuman}
            onCheckedChange={(v) => onChange({ requireHuman: v === true })}
          />
          Requires human approval after this step
        </label>
        <div className="flex flex-wrap gap-2 border-t pt-4 lg:hidden">
          <Button variant="outline" size="sm" onClick={onAddBelow}>
            <Plus className="size-4" /> Add step after
          </Button>
          <Button variant="outline" size="sm" onClick={onAddBeside}>
            <Plus className="size-4" /> Add step beside
          </Button>
        </div>
      </div>
    </div>
  );
}
