export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

/**
 * Turns a value from outside into plain JSON that PostgreSQL can store. NUL
 * characters and broken surrogate pairs occur in real mail, and jsonb refuses both.
 */
export function toJson(value: unknown): Json {
  const text = JSON.stringify(value ?? null, (_key, item) =>
    typeof item === 'string' ? item.replaceAll('\u0000', '').toWellFormed() : item)
  return text === undefined ? null : JSON.parse(text)
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads a nested field. A field that does not exist is null; inherited properties are never read. */
export function getPath(value: Json, path: readonly string[]): Json {
  let current: Json = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return null
    current = (current as JsonObject)[key] ?? null
  }
  return current
}
