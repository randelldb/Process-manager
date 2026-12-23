import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { Json } from './json.ts'

export type SchemaCheck = { ok: true } | { ok: false; message: string }

const compiled = new Map<string, ValidateFunction>()

/** Compiles a JSON Schema (draft 2020-12). Throws when the schema itself is wrong. */
export function compileSchema(text: string): ValidateFunction {
  let validate = compiled.get(text)
  if (!validate) {
    // A new instance per schema, so that two flows can use the same $id.
    const ajv = new Ajv2020({ allErrors: true, strictTypes: false })
    addFormats.default(ajv)
    validate = ajv.compile(JSON.parse(text))
    if (compiled.size >= 500) compiled.clear()
    compiled.set(text, validate)
  }
  return validate
}

export function checkSchema(schemaText: string, value: Json): SchemaCheck {
  const validate = compileSchema(schemaText)
  if (validate(value)) return { ok: true }
  const message = (validate.errors ?? [])
    .map((error) => `${error.instancePath || 'value'} ${error.message ?? 'is not valid'}`)
    .join('; ')
  return { ok: false, message }
}
