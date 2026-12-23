import { resolveReference, resolveValue, isObject, type Condition, type Scope } from '@process-manager/flow'
import { isDeepStrictEqual } from 'node:util'

export function isTrue(condition: Condition, scope: Scope): boolean {
  const actual = resolveReference(condition.path, scope)
  const expected = resolveValue(condition.value ?? null, scope)
  const empty = actual === null || actual === ''
    || (Array.isArray(actual) && actual.length === 0)
    || (isObject(actual) && Object.keys(actual).length === 0)

  switch (condition.op) {
    case 'is_empty': return empty
    case 'not_empty': return !empty
    case 'eq': return isDeepStrictEqual(actual, expected)
    case 'neq': return !isDeepStrictEqual(actual, expected)
    case 'in': return (expected as unknown[]).some((item) => isDeepStrictEqual(actual, item))
  }
  if (typeof actual !== 'number') throw new Error(`"${condition.path}" is not a number, so ${condition.op} cannot compare it`)
  const limit = expected as number
  switch (condition.op) {
    case 'gt': return actual > limit
    case 'gte': return actual >= limit
    case 'lt': return actual < limit
    case 'lte': return actual <= limit
  }
}
