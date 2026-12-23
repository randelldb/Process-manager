import { getPath, type Json, type JsonObject } from './json.ts'

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g

export class TemplateError extends Error {}

/** The fields that a template uses, each as a path. Throws when a placeholder is malformed. */
export function templateFields(template: string): string[][] {
  const rest = template.replace(PLACEHOLDER, '')
  if (rest.includes('{{') || rest.includes('}}')) {
    throw new TemplateError('contains a placeholder that is not written as {{ name }} or {{ name.field }}')
  }
  return [...template.matchAll(PLACEHOLDER)].map((match) => match[1]!.split('.'))
}

/**
 * Fills in {{ name.field }} placeholders. Templates have no logic. An empty value is
 * an error, because a half-filled email should reach an operator and not the sender.
 */
export function renderTemplate(template: string, values: JsonObject): string {
  templateFields(template)
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const text = asText(getPath(values, name.split('.')))
    if (text === null) throw new TemplateError(`the template field "${name}" has no text value`)
    return text
  })
}

function asText(value: Json): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.length > 0) {
    const items = value.map(asText)
    return items.includes(null) ? null : items.join(', ')
  }
  return null
}
