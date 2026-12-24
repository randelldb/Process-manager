/**
 * The engine package is the only place that uses Mastra. Everything else talks to the
 * interfaces exported here, so the agent framework can be replaced by rewriting this package
 * (in practice: agent.ts and model.ts).
 */
import { testConnection, type LlmConnection } from './model.ts';
import { streamTurn } from './agent.ts';
import { routeMessage } from './router.ts';
import { RunEngine, type RunHost } from './runner.ts';

export type { LlmConnection };
export type { ChatMessage, StreamEvent, TurnTool } from './agent.ts';
export type { ProcessSnapshot, RunEventRecord, RunHost, RunPush } from './runner.ts';
export { RunEngine } from './runner.ts';
export type { RoutableMessage, RoutableProcess, RoutingDecision } from './router.ts';
export { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_GUARDRAILS } from './router.ts';
export { Sandbox, type SandboxConfig } from './sandbox.ts';
export {
  fetchReadable,
  ToolError,
  type SkillSource,
  type ToolContext,
  tools as toolDefinitions,
  type WebSearchConnection,
} from './tools/index.ts';

export type Engine = {
  testConnection(connection: LlmConnection): Promise<string>;
  routeMessage: typeof routeMessage;
  /** One streamed assistant turn with the given tools. */
  chat: typeof streamTurn;
  runs: RunEngine;
};

export function createEngine(host: RunHost): Engine {
  return { testConnection, routeMessage, chat: streamTurn, runs: new RunEngine(host) };
}
