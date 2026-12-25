import { stepLayers } from '@pm/shared';

/**
 * Editing operations on the step flow, as pure functions. Steps refer to each other by `key`
 * (the step id for saved steps, a random id for new ones). The array order is kept topological
 * (every step after the steps it depends on); within a layer it also sets the left-to-right order.
 */
export type FlowStep = { key: string; dependsOn: string[] };

const without = <T>(list: T[], value: T) => list.filter((v) => v !== value);
const unique = <T>(list: T[]) => [...new Set(list)];

/** Steps that `key` depends on, directly or indirectly. */
export function ancestors<T extends FlowStep>(steps: T[], key: string): Set<string> {
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const seen = new Set<string>();
  const visit = (k: string) => {
    for (const d of byKey.get(k)?.dependsOn ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      visit(d);
    }
  };
  visit(key);
  return seen;
}

/** Sorts so every step comes after the steps it depends on, keeping the current order otherwise. */
export function topoSort<T extends FlowStep>(steps: T[]): T[] {
  const placed = new Set<string>();
  const rest = [...steps];
  const out: T[] = [];
  while (rest.length) {
    const i = rest.findIndex((s) => s.dependsOn.every((d) => placed.has(d)));
    // A cycle cannot be built in the editor; if one exists anyway, keep the order as it is.
    const [next] = rest.splice(i === -1 ? 0 : i, 1);
    placed.add(next!.key);
    out.push(next!);
  }
  return out;
}

/** Adds `step` directly below `key`: it runs after `key`, and what ran after `key` now runs after it. */
export function addBelow<T extends FlowStep>(steps: T[], key: string, step: T): T[] {
  const index = steps.findIndex((s) => s.key === key);
  const rewired = steps.map((s) =>
    s.dependsOn.includes(key)
      ? { ...s, dependsOn: unique(s.dependsOn.map((d) => (d === key ? step.key : d))) }
      : s,
  );
  rewired.splice(index + 1, 0, { ...step, dependsOn: [key] });
  return rewired;
}

/** Adds `step` next to `key`: it runs after the same steps, at the same time as `key`. */
export function addBeside<T extends FlowStep>(
  steps: T[],
  key: string,
  side: 'left' | 'right',
  step: T,
): T[] {
  const index = steps.findIndex((s) => s.key === key);
  const sibling = steps[index]!;
  const out = [...steps];
  out.splice(side === 'left' ? index : index + 1, 0, {
    ...step,
    dependsOn: [...sibling.dependsOn],
  });
  return out;
}

export type ConnectResult<T> = { ok: true; steps: T[] } | { ok: false; reason: string };

/** Makes `target` run after `source`. Refused when that would create a loop. */
export function connect<T extends FlowStep>(
  steps: T[],
  source: string,
  target: string,
): ConnectResult<T> {
  if (source === target) return { ok: false, reason: 'A step cannot run after itself.' };
  if (ancestors(steps, source).has(target))
    return {
      ok: false,
      reason: 'That would make a loop: the step already runs before the other one.',
    };
  const next = steps.map((s) =>
    s.key === target ? { ...s, dependsOn: unique([...s.dependsOn, source]) } : s,
  );
  return { ok: true, steps: topoSort(next) };
}

export function disconnect<T extends FlowStep>(steps: T[], source: string, target: string): T[] {
  return steps.map((s) =>
    s.key === target ? { ...s, dependsOn: without(s.dependsOn, source) } : s,
  );
}

/** Removes a step; the steps after it now run after the steps it ran after, so the flow stays connected. */
export function removeStep<T extends FlowStep>(steps: T[], key: string): T[] {
  const removed = steps.find((s) => s.key === key);
  if (!removed) return steps;
  return steps
    .filter((s) => s.key !== key)
    .map((s) =>
      s.dependsOn.includes(key)
        ? {
            ...s,
            dependsOn: unique(s.dependsOn.flatMap((d) => (d === key ? removed.dependsOn : [d]))),
          }
        : s,
    );
}

/** For saving: the steps in topological order with `after` as indexes into that order. */
export function toAfterIndexes<T extends FlowStep>(steps: T[]): { step: T; after: number[] }[] {
  const sorted = topoSort(steps);
  const index = new Map(sorted.map((s, i) => [s.key, i]));
  return sorted.map((step) => ({
    step,
    after: step.dependsOn.flatMap((d) => (index.has(d) ? [index.get(d)!] : [])),
  }));
}

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 72;
const X_GAP = 264;
const Y_GAP = 136;

/**
 * Top-to-bottom layout: a step's row is one below the deepest step it runs after. Within a row,
 * each step wants to sit under the average column of the steps it runs after (so paths stay
 * straight); steps are spread so they do not overlap, keeping their wanted average.
 */
export function layout(steps: FlowStep[]): Map<string, { x: number; y: number }> {
  const layers = stepLayers(steps.map((s) => ({ id: s.key, dependsOn: s.dependsOn })));
  const rows: FlowStep[][] = [];
  for (const s of steps) (rows[layers.get(s.key) ?? 0] ??= []).push(s);

  const column = new Map<string, number>();
  const positions = new Map<string, { x: number; y: number }>();
  rows.forEach((row = [], layer) => {
    const wanted = row.map((s, i) => {
      const cols = s.dependsOn.flatMap((d) => (column.has(d) ? [column.get(d)!] : []));
      const col = cols.length
        ? cols.reduce((a, b) => a + b, 0) / cols.length
        : i - (row.length - 1) / 2;
      return { s, i, col };
    });
    wanted.sort((a, b) => a.col - b.col || a.i - b.i);
    const cols: number[] = [];
    for (const w of wanted) cols.push(cols.length ? Math.max(w.col, cols.at(-1)! + 1) : w.col);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const shift = mean(wanted.map((w) => w.col)) - mean(cols);
    wanted.forEach((w, i) => {
      const col = cols[i]! + shift;
      column.set(w.s.key, col);
      positions.set(w.s.key, { x: col * X_GAP - NODE_WIDTH / 2, y: layer * Y_GAP });
    });
  });
  return positions;
}
