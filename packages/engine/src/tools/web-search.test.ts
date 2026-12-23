import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type KeylessEndpoints,
  KeylessRing,
  type KeylessVendor,
  parseExaText,
  parseMcpText,
} from './web-search.ts';

type Behaviour = 'ok' | 429 | 403 | 500 | 400 | 'rate-limit-tool-error';

/** One fake server playing all four vendors, each answering in its own format. */
const behaviour: Record<KeylessVendor, Behaviour> = {
  exa: 'ok',
  parallel: 'ok',
  firecrawl: 'ok',
  keenable: 'ok',
};
const calls: {
  vendor: string;
  body: Record<string, unknown>;
  headers: IncomingMessage['headers'];
}[] = [];

function reply(vendor: KeylessVendor, res: ServerResponse) {
  const b = behaviour[vendor];
  if (typeof b === 'number') {
    res.writeHead(b, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: b === 429 ? 'Too Many Requests' : 'nope' }));
    return;
  }
  if (b === 'rate-limit-tool-error') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const msg = {
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'Free tier rate limit exceeded' }] },
    };
    res.end(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
    return;
  }
  const mcp = (text: string) => ({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }] },
  });
  if (vendor === 'exa') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text =
      'Title: Exa one\nURL: https://exa.test/1\nPublished: N/A\nHighlights:\nFirst line\nsecond line\n\n---\n\nTitle: Exa two\nURL: https://exa.test/2\nHighlights:\nMore';
    res.end(`event: message\ndata: ${JSON.stringify(mcp(text))}\n\n`);
  } else if (vendor === 'parallel') {
    res.writeHead(200, { 'content-type': 'application/json' });
    const text = JSON.stringify({
      results: [{ url: 'https://parallel.test/1', title: 'Parallel one', excerpts: ['a', 'b'] }],
    });
    res.end(JSON.stringify(mcp(text)));
  } else if (vendor === 'firecrawl') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: {
          web: [{ url: 'https://firecrawl.test/1', title: 'Firecrawl one', description: 'desc' }],
        },
      }),
    );
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [{ url: 'https://keenable.test/1', title: 'Keenable one', snippet: 'snip' }],
      }),
    );
  }
}

let server: ReturnType<typeof createServer>;
let endpoints: KeylessEndpoints;
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const vendor = req.url!.slice(1) as KeylessVendor;
    calls.push({ vendor, body: JSON.parse(raw || '{}'), headers: req.headers });
    reply(vendor, res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  endpoints = {
    exa: `${base}/exa`,
    parallel: `${base}/parallel`,
    firecrawl: `${base}/firecrawl`,
    keenable: `${base}/keenable`,
  };
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));
beforeEach(() => {
  calls.length = 0;
  for (const v of Object.keys(behaviour) as KeylessVendor[]) behaviour[v] = 'ok';
});

const signal = () => new AbortController().signal;

describe('keyless ring', () => {
  it('parses every vendor format', async () => {
    const ring = new KeylessRing(endpoints, 0);
    const got = [];
    for (let i = 0; i < 4; i++) got.push(await ring.search('q', 5, signal()));
    expect(got.map((g) => g.provider)).toEqual([
      'exa (keyless)',
      'parallel (keyless)',
      'firecrawl (keyless)',
      'keenable (keyless)',
    ]);
    expect(got[0]!.results).toEqual([
      { title: 'Exa one', url: 'https://exa.test/1', snippet: 'First line second line' },
      { title: 'Exa two', url: 'https://exa.test/2', snippet: 'More' },
    ]);
    expect(got[1]!.results[0]).toEqual({
      title: 'Parallel one',
      url: 'https://parallel.test/1',
      snippet: 'a b',
    });
    expect(got[2]!.results[0]).toMatchObject({ url: 'https://firecrawl.test/1', snippet: 'desc' });
    expect(got[3]!.results[0]).toMatchObject({ url: 'https://keenable.test/1', snippet: 'snip' });
  });

  it('rotates the starting vendor round-robin and wraps around', async () => {
    const ring = new KeylessRing(endpoints, 3);
    const first = await ring.search('q', 5, signal());
    const second = await ring.search('q', 5, signal());
    expect([first.provider, second.provider]).toEqual(['keenable (keyless)', 'exa (keyless)']);
  });

  it('fails over on rate limits, refusals and server errors', async () => {
    behaviour.exa = 'rate-limit-tool-error';
    behaviour.parallel = 429;
    behaviour.firecrawl = 403;
    const ring = new KeylessRing(endpoints, 0);
    const r = await ring.search('q', 5, signal());
    expect(r.provider).toBe('keenable (keyless)');
    expect(calls.map((c) => c.vendor)).toEqual(['exa', 'parallel', 'firecrawl', 'keenable']);
  });

  it('stops on a bad request instead of trying everyone', async () => {
    behaviour.exa = 400;
    const ring = new KeylessRing(endpoints, 0);
    await expect(ring.search('q', 5, signal())).rejects.toThrow(/exa: HTTP 400/);
    expect(calls).toHaveLength(1);
  });

  it('reports when every vendor is unavailable', async () => {
    for (const v of Object.keys(behaviour) as KeylessVendor[]) behaviour[v] = 500;
    const ring = new KeylessRing(endpoints, 0);
    await expect(ring.search('q', 5, signal())).rejects.toThrow(
      /All keyless search providers are unavailable/,
    );
    expect(calls).toHaveLength(4);
  });

  it('sends no identifying data', async () => {
    const ring = new KeylessRing(endpoints, 0);
    for (let i = 0; i < 4; i++) await ring.search('notion licence', 3, signal());
    for (const c of calls) {
      expect(c.headers.authorization).toBeUndefined();
      expect(c.headers.cookie).toBeUndefined();
    }
    expect(calls[0]!.body).toMatchObject({
      params: { name: 'web_search_exa', arguments: { query: 'notion licence', numResults: 3 } },
    });
    expect(calls[1]!.body).toMatchObject({
      params: { name: 'web_search', arguments: { objective: 'notion licence' } },
    });
    expect(calls[3]!.headers['x-keenable-title']).toBe('process-manager');
  });
});

describe('parsers', () => {
  it('reads MCP JSON-RPC errors', () => {
    expect(() =>
      parseMcpText(
        'exa',
        JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'Rate limit hit' } }),
      ),
    ).toThrow(/Rate limit/);
  });
  it('ignores Exa blocks without a URL', () => {
    expect(parseExaText('Title: x\nHighlights:\ny')).toEqual([]);
  });
});
