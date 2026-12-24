export function formatDuration(from: string | null, to: string | null): string {
  if (!from) return '–';
  const ms = (to ? new Date(to) : new Date()).getTime() - new Date(from).getTime();
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function formatCost(n: number): string {
  if (n === 0) return '0.00';
  return n < 0.01 ? n.toFixed(4) : n.toFixed(2);
}

export function formatTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '–';
}

export const isActive = (status: string) => status === 'queued' || status === 'running';
