/**
 * Web search backends.
 *
 * - `keyless`: a round-robin ring over the free, keyless tiers of Exa, Parallel, Firecrawl and
 *   Keenable (the same public endpoints Hermes Agent uses). Each search starts at the next vendor
 *   in the ring; when a vendor is rate limited, refuses this client (401/402/403), errors
 *   server-side (5xx) or cannot be reached, the search moves on to the next vendor. Other errors
 *   (a bad request) stop the walk, because they would fail everywhere.
 * - `provider`: the administrator's own Tavily or Brave Search account, with an API key.
 *
 * No user or installation identifiers are sent to the keyless vendors. Parallel gets a random
 * per-process session id (its free tier uses it for rate limiting only).
 */
import { randomBytes } from 'node:crypto';

export type SearchResult = { title: string; url: string; snippet: string };
export type SearchResponse = { results: SearchResult[]; provider: string };

export type KeylessVendor = 'exa' | 'parallel' | 'firecrawl' | 'keenable';
export const KEYLESS_RING: readonly KeylessVendor[] = ['exa', 'parallel', 'firecrawl', 'keenable'];

export type WebSearchConnection =
  { mode: 'keyless' } | { mode: 'provider'; provider: 'tavily' | 'brave'; apiKey: string };

/** Endpoints, overridable for tests. */
export type KeylessEndpoints = Record<KeylessVendor, string>;
export const DEFAULT_KEYLESS_ENDPOINTS: KeylessEndpoints = {
  exa: 'https://mcp.exa.ai/mcp',
  parallel: 'https://search.parallel.ai/mcp',
  firecrawl: 'https://api.firecrawl.dev/v2/search',
  keenable: 'https://api.keenable.ai/v1/search/public',
};

const TIMEOUT_MS = 30_000;
const MAX_SNIPPET = 600;
const SESSION_ID = randomBytes(16).toString('hex');

/** A search failure. `failover` marks errors another vendor may not have. */
export class SearchError extends Error {
  constructor(
    message: string,
    readonly failover: boolean,
  ) {
    super(message);
  }
}

const RATE_LIMIT = /rate.?limit|too many requests|quota|slow down|\b429\b/i;

function httpError(vendor: string, status: number, body: string): SearchError {
  const text = body.trim().slice(0, 300);
  const failover =
    status === 429 || status === 401 || status === 402 || status === 403 || status >= 500;
  return new SearchError(
    `${vendor}: HTTP ${status}${text ? ` ${text}` : ''}`,
    failover || RATE_LIMIT.test(text),
  );
}

async function post(
  vendor: string,
  url: string,
  body: unknown,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
  } catch (err) {
    if (signal.aborted) throw err;
    // Network errors and time-outs: another vendor may still answer.
    throw new SearchError(`${vendor}: ${(err as Error).message}`, true);
  }
  const text = await res.text();
  if (!res.ok) throw httpError(vendor, res.status, text);
  return text;
}

/** First text item of an MCP `tools/call` result; plain JSON or SSE `data:` lines. */
export function parseMcpText(vendor: string, body: string): string {
  const trimmed = body.trim();
  const candidates = trimmed.startsWith('{') ? [trimmed] : [];
  for (const line of body.split(/\r\n|\r|\n/))
    if (line.startsWith('data: ')) candidates.push(line.slice(6));
  for (const candidate of candidates) {
    let data: {
      error?: { message?: string };
      result?: { isError?: boolean; content?: { type?: string; text?: string }[] };
    };
    try {
      data = JSON.parse(candidate);
    } catch {
      continue;
    }
    const texts = (data.result?.content ?? []).map((c) => c.text ?? '').filter(Boolean);
    if (data.error) {
      const message = data.error.message ?? JSON.stringify(data.error);
      throw new SearchError(`${vendor}: ${message}`, RATE_LIMIT.test(message));
    }
    if (data.result?.isError) {
      const message = texts.join(' ') || 'tool call failed';
      throw new SearchError(`${vendor}: ${message}`, RATE_LIMIT.test(message));
    }
    if (texts[0]) return texts[0];
  }
  throw new SearchError(`${vendor}: unexpected response`, true);
}

const mcpCall = (tool: string, args: unknown) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: tool, arguments: args },
});

const clip = (s: string) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_SNIPPET ? `${flat.slice(0, MAX_SNIPPET)}…` : flat;
};

/** Exa returns `---`-separated blocks with `Title:` / `URL:` / `Highlights:` lines. */
export function parseExaText(text: string): SearchResult[] {
  const labels = /^(Title|URL|Highlights|Published|Author):/;
  const results: SearchResult[] = [];
  for (const block of text.split(/\n---\n/)) {
    let title = '';
    let url = '';
    let inHighlights = false;
    const highlights: string[] = [];
    for (const raw of block.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('Title:')) title = line.slice(6).trim();
      else if (line.startsWith('URL:')) url = line.slice(4).trim();
      else if (inHighlights && line && !labels.test(line)) highlights.push(line);
      if (labels.test(line)) inHighlights = line.startsWith('Highlights:');
    }
    if (url) results.push({ title, url, snippet: clip(highlights.join(' ')) });
  }
  return results;
}

type Searcher = (
  query: string,
  max: number,
  signal: AbortSignal,
  endpoints: KeylessEndpoints,
) => Promise<SearchResult[]>;

const keylessSearchers: Record<KeylessVendor, Searcher> = {
  async exa(query, max, signal, endpoints) {
    const body = await post(
      'exa',
      endpoints.exa,
      mcpCall('web_search_exa', { query, numResults: max }),
      signal,
    );
    return parseExaText(parseMcpText('exa', body));
  },
  async parallel(query, max, signal, endpoints) {
    const body = await post(
      'parallel',
      endpoints.parallel,
      mcpCall('web_search', { objective: query, search_queries: [query], session_id: SESSION_ID }),
      signal,
    );
    const data = JSON.parse(parseMcpText('parallel', body)) as {
      results?: { url?: string; title?: string; excerpts?: string[] }[];
    };
    return (data.results ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: clip((r.excerpts ?? []).join(' ')),
    }));
  },
  async firecrawl(query, max, signal, endpoints) {
    const body = await post('firecrawl', endpoints.firecrawl, { query, limit: max }, signal);
    const data = JSON.parse(body) as {
      data?: { web?: { url?: string; title?: string; description?: string }[] };
    };
    return (data.data?.web ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: clip(r.description ?? ''),
    }));
  },
  async keenable(query, max, signal, endpoints) {
    const body = await post(
      'keenable',
      endpoints.keenable,
      { query, max_results: max },
      signal,
      // Keenable's public endpoints require an application name.
      { 'x-keenable-title': 'process-manager' },
    );
    const data = JSON.parse(body) as {
      results?: { url?: string; title?: string; snippet?: string; description?: string }[];
    };
    return (data.results ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: clip(r.snippet ?? r.description ?? ''),
    }));
  },
};

/** Round-robin over the keyless vendors, with failover to the next one. */
export class KeylessRing {
  private cursor: number;

  constructor(
    private readonly endpoints: KeylessEndpoints = DEFAULT_KEYLESS_ENDPOINTS,
    start = randomBytes(1)[0]! % KEYLESS_RING.length,
  ) {
    this.cursor = start;
  }

  /** The order the next search will try the vendors in (advances the cursor). */
  private nextOrder(): KeylessVendor[] {
    const start = this.cursor;
    this.cursor = (this.cursor + 1) % KEYLESS_RING.length;
    return [...KEYLESS_RING.slice(start), ...KEYLESS_RING.slice(0, start)];
  }

  async search(query: string, max: number, signal: AbortSignal): Promise<SearchResponse> {
    const tried: string[] = [];
    for (const vendor of this.nextOrder()) {
      try {
        const results = (await keylessSearchers[vendor](query, max, signal, this.endpoints))
          .filter((r) => r.url)
          .slice(0, max);
        return { results, provider: `${vendor} (keyless)` };
      } catch (err) {
        if (signal.aborted) throw err;
        const e =
          err instanceof SearchError
            ? err
            : new SearchError(`${vendor}: ${(err as Error).message}`, true);
        if (!e.failover) throw e;
        tried.push(e.message);
      }
    }
    throw new SearchError(
      `All keyless search providers are unavailable right now (${tried.join('; ')}). Try again later, or configure your own provider in Settings → Web search.`,
      false,
    );
  }
}

/** Search with the administrator's own Tavily or Brave account. */
export async function providerSearch(
  conn: { provider: 'tavily' | 'brave'; apiKey: string },
  query: string,
  max: number,
  signal: AbortSignal,
): Promise<SearchResponse> {
  const timed = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  if (conn.provider === 'tavily') {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { authorization: `Bearer ${conn.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, max_results: max }),
      signal: timed,
    });
    if (!res.ok) throw httpError('tavily', res.status, await res.text());
    const data = (await res.json()) as {
      results?: { title: string; url: string; content: string }[];
    };
    return {
      provider: 'tavily',
      results: (data.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: clip(r.content),
      })),
    };
  }
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(max));
  const res = await fetch(url, {
    headers: { 'x-subscription-token': conn.apiKey, accept: 'application/json' },
    signal: timed,
  });
  if (!res.ok) throw httpError('brave', res.status, await res.text());
  const data = (await res.json()) as {
    web?: { results?: { title: string; url: string; description: string }[] };
  };
  return {
    provider: 'brave',
    results: (data.web?.results ?? []).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: clip(r.description.replace(/<\/?strong>/g, '')),
    })),
  };
}
