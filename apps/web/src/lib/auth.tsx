import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import type { Me } from '@pm/shared';
import { api } from './api';

type AuthState = { user: Me | null; loading: boolean; refresh: () => Promise<unknown> };

const AuthContext = createContext<AuthState>({
  user: null,
  loading: true,
  refresh: async () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api.get<Me>('/auth/me').catch(() => null),
    staleTime: Infinity,
  });

  useEffect(() => {
    const onUnauthorized = () => queryClient.setQueryData(['me'], null);
    window.addEventListener('pm:unauthorized', onUnauthorized);
    return () => window.removeEventListener('pm:unauthorized', onUnauthorized);
  }, [queryClient]);

  return (
    <AuthContext.Provider
      value={{ user: me.data ?? null, loading: me.isPending, refresh: me.refetch }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
