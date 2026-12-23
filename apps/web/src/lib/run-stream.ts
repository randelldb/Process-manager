import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { RunEventView } from '@pm/shared';

/**
 * Live events of a run over SSE. The server sends the backlog first, then new events as they are
 * written. Each event (and each usage update) also refreshes the run detail query.
 */
export function useRunStream(runId: string, enabled: boolean) {
  const [events, setEvents] = useState<RunEventView[]>([]);
  const [connected, setConnected] = useState(false);
  const queryClient = useQueryClient();
  const refreshTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    setEvents([]);
  }, [runId]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['runs', runId] });
        queryClient.invalidateQueries({ queryKey: ['runs'], exact: true });
        queryClient.invalidateQueries({ queryKey: ['human-requests'] });
      }, 250);
    };
    const source = new EventSource(`/api/runs/${runId}/stream`);
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.addEventListener('event', (e) => {
      const event = JSON.parse((e as MessageEvent).data) as RunEventView;
      setEvents((prev) => (prev.some((p) => p.id === event.id) ? prev : [...prev, event]));
      refresh();
    });
    source.addEventListener('update', refresh);
    return () => {
      source.close();
      window.clearTimeout(refreshTimer.current);
      setConnected(false);
    };
  }, [runId, enabled, queryClient]);

  return { events, connected };
}
