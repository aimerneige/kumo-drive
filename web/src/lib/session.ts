import { MutationCache, QueryCache, QueryClient, useMutation, useQuery, type QueryKey } from '@tanstack/react-query'
import { createContext, use } from 'react'
import { api, ApiError, type Bootstrap, type Listing, type Me } from './api'
import { notifyError } from './store'

function onError(e: unknown) {
  if (e instanceof ApiError && e.code === 'unauthorized') void queryClient.invalidateQueries({ queryKey: ['bootstrap'] })
}

export const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
  defaultOptions: {
    queries: { staleTime: 10_000, retry: (n, e) => n < 2 && e instanceof ApiError && e.code === 'network' },
  },
})

export const bootstrapQuery = { queryKey: ['bootstrap'], queryFn: () => api<Bootstrap>('GET', '/bootstrap'), staleTime: 60_000 }

export const SiteCtx = createContext<Bootstrap | null>(null)
export const useBoot = () => use(SiteCtx)!
export const useMe = () => useBoot().user as Me
export const canWrite = (u: Me | null) => !!u && u.role !== 'viewer'

export const refreshFiles = () => {
  void queryClient.invalidateQueries({ queryKey: ['list'] })
  void queryClient.invalidateQueries({ queryKey: ['usage'] })
}

export type View = 'folder' | 'shared' | 'recent' | 'starred' | 'trash' | 'search'
export const useListing = (view: View, params = '') =>
  useQuery({ queryKey: ['list', view, params], queryFn: ({ signal }) => api<Listing>('GET', `/list/${view}${params && `?${params}`}`, undefined, signal) })

/** A mutation that reports failure in a snackbar unless told otherwise. */
export function useAct<V = void, R = unknown>(fn: (v: V) => Promise<R>, o: { done?: (r: R, v: V) => void; refresh?: QueryKey[]; quiet?: boolean } = {}) {
  return useMutation({
    mutationFn: fn,
    onSuccess(r, v) {
      if (o.refresh) for (const queryKey of o.refresh) void queryClient.invalidateQueries({ queryKey })
      else refreshFiles()
      o.done?.(r, v)
    },
    onError: (e) => {
      if (!o.quiet) notifyError(e)
    },
  })
}
