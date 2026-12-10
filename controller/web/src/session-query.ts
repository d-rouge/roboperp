import { useQuery } from '@tanstack/react-query'
import { fetchSession, type SessionState } from './session'

export const SESSION_QUERY_KEY = ['controller', 'session'] as const

export function useSession() {
  return useQuery<SessionState>({
    queryKey: SESSION_QUERY_KEY,
    queryFn: ({ signal }) => fetchSession(signal),
    retry: false,
    refetchOnWindowFocus: true,
  })
}
