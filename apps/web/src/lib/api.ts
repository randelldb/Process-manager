/** Small fetch wrapper for the JSON API. Throws ApiRequestError on non-2xx responses. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login' && path !== '/auth/me') {
      window.dispatchEvent(new Event('pm:unauthorized'));
    }
    throw new ApiRequestError(res.status, data?.error ?? res.statusText, data?.details);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  delete: <T = void>(path: string) => request<T>('DELETE', path),
};

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Turns a 400 response with zod issues into one readable line. */
export function validationText(err: unknown): string {
  if (err instanceof ApiRequestError && Array.isArray(err.details)) {
    const parts = err.details.map((d: { path?: (string | number)[]; message?: string } | string) =>
      typeof d === 'string' ? d : `${d.path?.join('.') || 'input'}: ${d.message}`,
    );
    return parts.join('\n');
  }
  return errorText(err);
}
