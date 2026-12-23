/**
 * The engine package is the only place that uses Mastra. Everything else talks to the
 * interfaces exported here, so the agent framework can be replaced by rewriting this package
 * (in practice: agent.ts and model.ts).
 */
import { testConnection, type LlmConnection } from './model.ts';
import { RunEngine, type RunHost } from './runner.ts';

export type { LlmConnection };
export type { ProcessSnapshot, RunEventRecord, RunHost, RunPush } from './runner.ts';
export { RunEngine } from './runner.ts';
export { Sandbox, type SandboxConfig } from './sandbox.ts';
export {
  fetchReadable,
  ToolError,
  type SkillSource,
  type WebSearchConnection,
} from './tools/index.ts';

export type Engine = {
  testConnection(connection: LlmConnection): Promise<string>;
  runs: RunEngine;
};

export function createEngine(host: RunHost): Engine {
  return { testConnection, runs: new RunEngine(host) };
}
