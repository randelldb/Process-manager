import { getPath, isObject, type Json, type JsonObject } from './json.ts'

export type Reference =
  | { root: 'trigger' | 'run' | 'replies'; path: string[] }
  | { root: 'output'; step: string; path: string[] }
  | { root: 'visits'; step: string }

/** The values that references can reach. Nothing else about a run is visible to a step. */
export interface Scope {
  trigger: JsonObject
  run: JsonObject
  replies: Json[]
  outputs: JsonObject
  visits: Record<string, number>
}

export class BadReference extends Error {}

export function isReference(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('$.')
}

export function parseReference(text: string): Reference {
  const parts = text.split('.')
  const [dollar, root, ...rest] = parts
  if (dollar !== '$' || parts.slice(1).some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
    throw new BadReference(`"${text}" is not a valid reference`)
  }
  if (root === 'trigger' || root === 'run' || root === 'replies') return { root, path: rest }
  if (root === 'steps' && rest.length >= 2 && rest[1] === 'output') {
    return { root: 'output', step: rest[0]!, path: rest.slice(2) }
  }
  if (root === 'visits' && rest.length === 1) return { root, step: rest[0]! }
  throw new BadReference(
    `"${text}" must start with $.trigger, $.steps.<name>.output, $.replies, $.visits.<name> or $.run`)
}

export function resolveReference(text: string, scope: Scope): Json {
  const reference = parseReference(text)
  if (reference.root === 'visits') return scope.visits[reference.step] ?? 0
  if (reference.root === 'output') {
    if (!Object.hasOwn(scope.outputs, reference.step)) {
      throw new BadReference(`"${text}" has no value, because step "${reference.step}" has no output yet`)
    }
    return getPath(scope.outputs[reference.step] ?? null, reference.path)
  }
  return getPath(scope[reference.root], reference.path)
}

/** Replaces every reference inside a value, at any depth. */
export function resolveValue(value: Json, scope: Scope): Json {
  if (isReference(value)) return resolveReference(value, scope)
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, scope))
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item as Json, scope)]))
  }
  return value
}

export function findReferences(value: unknown): string[] {
  if (isReference(value)) return [value]
  if (Array.isArray(value)) return value.flatMap(findReferences)
  if (isObject(value)) return Object.values(value).flatMap(findReferences)
  return []
}
