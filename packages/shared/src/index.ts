import { z } from 'zod';

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export const loginInputSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginInputSchema>;

export const meSchema = z.object({ username: z.string() });
export type Me = z.infer<typeof meSchema>;

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** Secret names are used as environment variable names. */
export const secretNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, 'Use an environment variable name, e.g. GITHUB_TOKEN')
  .max(100);

export const createSecretInputSchema = z.object({
  name: secretNameSchema,
  value: z.string().min(1),
});
export type CreateSecretInput = z.infer<typeof createSecretInputSchema>;

export const updateSecretInputSchema = z.object({
  value: z.string().min(1),
});
export type UpdateSecretInput = z.infer<typeof updateSecretInputSchema>;

/** What the API returns for a secret. The value is never included. */
export const secretSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SecretSummary = z.infer<typeof secretSummarySchema>;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const llmSettingsSchema = z.object({
  baseUrl: z.string(),
  model: z.string(),
  /** Price in the user's currency per 1 million input tokens. */
  inputPricePerMillion: z.number().nonnegative(),
  /** Price in the user's currency per 1 million output tokens. */
  outputPricePerMillion: z.number().nonnegative(),
  hasApiKey: z.boolean(),
});
export type LlmSettings = z.infer<typeof llmSettingsSchema>;

export const updateLlmSettingsInputSchema = z.object({
  baseUrl: z.url(),
  model: z.string().min(1),
  inputPricePerMillion: z.number().nonnegative(),
  outputPricePerMillion: z.number().nonnegative(),
  /** When set, replaces the stored API key. When omitted, the stored key is kept. */
  apiKey: z.string().min(1).optional(),
});
export type UpdateLlmSettingsInput = z.infer<typeof updateLlmSettingsInputSchema>;

export const webSearchProviderSchema = z.enum(['tavily', 'brave']);
export type WebSearchProvider = z.infer<typeof webSearchProviderSchema>;

export const webSearchSettingsSchema = z.object({
  provider: webSearchProviderSchema,
  hasApiKey: z.boolean(),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

export const updateWebSearchSettingsInputSchema = z.object({
  provider: webSearchProviderSchema,
  apiKey: z.string().min(1).optional(),
});
export type UpdateWebSearchSettingsInput = z.infer<typeof updateWebSearchSettingsInputSchema>;

export const runLimitsSchema = z.object({
  maxToolCalls: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
});
export type RunLimits = z.infer<typeof runLimitsSchema>;

export const systemPromptSchema = z.object({
  systemPrompt: z.string(),
});
export type SystemPromptSettings = z.infer<typeof systemPromptSchema>;

export const settingsSchema = z.object({
  llm: llmSettingsSchema,
  webSearch: webSearchSettingsSchema,
  limits: runLimitsSchema,
  systemPrompt: z.string(),
});
export type Settings = z.infer<typeof settingsSchema>;

export const testConnectionResultSchema = z.object({
  ok: z.boolean(),
  reply: z.string().optional(),
  error: z.string().optional(),
});
export type TestConnectionResult = z.infer<typeof testConnectionResultSchema>;

// ---------------------------------------------------------------------------
// Generic
// ---------------------------------------------------------------------------

export const apiErrorSchema = z.object({
  error: z.string(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
