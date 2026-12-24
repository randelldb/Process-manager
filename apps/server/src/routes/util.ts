import type { Context } from 'hono';
import type { z } from 'zod';
import { badRequest } from '../services/errors.ts';

/** Parse and validate a JSON request body with a shared zod schema. */
export async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    throw badRequest('Request body must be JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw badRequest('Invalid input', parsed.error.issues);
  return parsed.data;
}
