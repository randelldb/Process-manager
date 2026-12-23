import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the fake model answers for one request. */
export type FakeReply = {
  text?: string;
  /** Returned as `reasoning_content`, like reasoning models (Mistral, DeepSeek) do. */
  reasoning?: string;
  /** Answer with this HTTP status and body instead of a completion. */
  error?: { status: number; body: unknown };
  toolCalls?: { name: string; args?: unknown; id?: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
};

export type FakeRequest = {
  model: string;
  messages: {
    role: string;
    content: unknown;
    tool_calls?: unknown[];
    reasoning_content?: string;
  }[];
  tools?: { function: { name: string } }[];
  stream?: boolean;
  response_format?: unknown;
};

/**
 * A minimal OpenAI-compatible `/chat/completions` server for tests. `handler` decides the reply
 * for each request (n = request index), so tests can script the model's behaviour.
 */
export async function startFakeLlm(
  handler: (req: FakeRequest, n: number) => FakeReply | Promise<FakeReply>,
  opts: { port?: number; host?: string } = {},
) {
  const requests: FakeRequest[] = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}') as FakeRequest;
    requests.push(body);
    if (req.headers.authorization !== 'Bearer test-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }
    let reply: FakeReply;
    try {
      reply = await handler(body, n++);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err) } }));
      return;
    }
    if (reply.error) {
      res.writeHead(reply.error.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.error.body));
      return;
    }
    const usage = { ...(reply.usage ?? { prompt_tokens: 10, completion_tokens: 5 }) };
    const fullUsage = { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens };
    const toolCalls = (reply.toolCalls ?? []).map((t, i) => ({
      index: i,
      id: t.id ?? `call_${n}_${i}`,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) },
    }));
    const finish = toolCalls.length ? 'tool_calls' : 'stop';
    const base = { id: `chatcmpl-${n}`, created: Math.floor(Date.now() / 1000), model: body.model };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: object) =>
        res.write(
          `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...o })}\n\n`,
        );
      send({
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      });
      if (reply.reasoning)
        send({
          choices: [
            { index: 0, delta: { reasoning_content: reply.reasoning }, finish_reason: null },
          ],
        });
      if (reply.text)
        send({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] });
      if (toolCalls.length)
        send({ choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
      send({ choices: [], usage: fullUsage });
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: reply.text ?? null,
                ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
                ...(toolCalls.length
                  ? { tool_calls: toolCalls.map(({ index: _i, ...t }) => t) }
                  : {}),
              },
              finish_reason: finish,
            },
          ],
          usage: fullUsage,
        }),
      );
    }
  });
  await new Promise<void>((ok) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
