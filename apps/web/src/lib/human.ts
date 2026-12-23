import { useQuery } from '@tanstack/react-query';
import type { OpenHumanRequest } from '@pm/shared';
import { api } from './api';

/** Open human requests (questions and approvals). Polled, and refreshed by run streams. */
export function useOpenHumanRequests() {
  return useQuery({
    queryKey: ['human-requests'],
    queryFn: () => api.get<OpenHumanRequest[]>('/human-requests'),
    refetchInterval: 5000,
  });
}
