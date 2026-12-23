/**
 * The engine package is the only place that uses Mastra. Everything else talks to the
 * interfaces exported here, so the agent framework can be replaced by rewriting this package.
 */
import { testConnection, type LlmConnection } from './model.ts';

export type { LlmConnection };

export type Engine = {
  testConnection(connection: LlmConnection): Promise<string>;
};

export function createEngine(): Engine {
  return { testConnection };
}
