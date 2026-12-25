import { describe, expect, it } from 'vitest';
import {
  addBelow,
  addBeside,
  connect,
  disconnect,
  type FlowStep,
  layout,
  removeStep,
  toAfterIndexes,
  topoSort,
} from './flow.ts';

const s = (key: string, dependsOn: string[] = []): FlowStep => ({ key, dependsOn });
const deps = (steps: FlowStep[]) => Object.fromEntries(steps.map((x) => [x.key, x.dependsOn]));
const keys = (steps: FlowStep[]) => steps.map((x) => x.key);

// intake → (licence, pricing) → report
const fork = () => [
  s('intake'),
  s('licence', ['intake']),
  s('pricing', ['intake']),
  s('report', ['licence', 'pricing']),
];

describe('flow editing', () => {
  it('adds below a step and moves what came after it below the new step', () => {
    const out = addBelow(fork(), 'licence', s('legal'));
    expect(keys(out)).toEqual(['intake', 'licence', 'legal', 'pricing', 'report']);
    expect(deps(out)).toMatchObject({ legal: ['licence'], report: ['legal', 'pricing'] });
  });

  it('adds beside a step with the same dependencies, on the chosen side', () => {
    const right = addBeside(fork(), 'licence', 'right', s('security'));
    expect(keys(right)).toEqual(['intake', 'licence', 'security', 'pricing', 'report']);
    expect(deps(right).security).toEqual(['intake']);
    const left = addBeside(fork(), 'licence', 'left', s('security'));
    expect(keys(left)).toEqual(['intake', 'security', 'licence', 'pricing', 'report']);
    // Beside the first step: another start step.
    expect(deps(addBeside(fork(), 'intake', 'right', s('other'))).other).toEqual([]);
  });

  it('connects steps, keeps the order topological and refuses loops', () => {
    const steps = [s('a'), s('b'), s('c', ['a'])];
    const result = connect(steps, 'c', 'b');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(keys(result.steps)).toEqual(['a', 'c', 'b']);
      expect(deps(result.steps).b).toEqual(['c']);
    }
    expect(connect(fork(), 'report', 'intake')).toMatchObject({ ok: false });
    expect(connect(fork(), 'licence', 'licence')).toMatchObject({ ok: false });
    // Connecting twice does not duplicate the dependency.
    const twice = connect(fork(), 'licence', 'report');
    expect(twice.ok && deps(twice.steps).report).toEqual(['licence', 'pricing']);
  });

  it('disconnects and removes steps without breaking the flow', () => {
    expect(deps(disconnect(fork(), 'pricing', 'report')).report).toEqual(['licence']);
    const out = removeStep(fork(), 'licence');
    expect(keys(out)).toEqual(['intake', 'pricing', 'report']);
    expect(deps(out).report).toEqual(['intake', 'pricing']);
    expect(deps(removeStep([s('a'), s('b', ['a']), s('c', ['b'])], 'b')).c).toEqual(['a']);
  });

  it('turns dependencies into "after" indexes in a valid order', () => {
    const steps = [s('report', ['licence']), s('licence', ['intake']), s('intake')];
    expect(keys(topoSort(steps))).toEqual(['intake', 'licence', 'report']);
    expect(toAfterIndexes(steps).map((x) => [x.step.key, x.after])).toEqual([
      ['intake', []],
      ['licence', [0]],
      ['report', [1]],
    ]);
  });

  it('lays out rows top to bottom and centres each row', () => {
    const pos = layout(fork());
    expect(pos.get('intake')!.y).toBe(0);
    expect(pos.get('licence')!.y).toBe(pos.get('pricing')!.y);
    expect(pos.get('licence')!.x).toBeLessThan(pos.get('pricing')!.x);
    expect(pos.get('report')!.y).toBeGreaterThan(pos.get('licence')!.y);
    expect(pos.get('intake')!.x).toBe(pos.get('report')!.x);
    // A step further down a path stays under its path.
    const paths = layout(addBelow(fork(), 'pricing', s('quote')));
    expect(paths.get('quote')!.x).toBe(paths.get('pricing')!.x);
  });
});
