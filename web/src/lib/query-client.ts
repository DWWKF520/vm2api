import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          if (error instanceof ApiError && error.status === 401) return false
          return failureCount < 1
        },
        refetchOnWindowFocus: false,
        // panel data is dashboard-grade, not live — remounting a page within
        // this window should read cache instead of re-hitting the gateway
        staleTime: 30_000,
      },
    },
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiError && error.status === 401) return
        handleServerError(error)
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        // 401 is the panel's "session expired" signal; api() has already
        // expired the session and announced it.
        if (error instanceof ApiError && error.status === 401) return
        // A mutation that brings its own onError reports the failure itself,
        // which is how every feature here does it. One that brings none used
        // to fail without a word, so this is the floor under all of them.
        if (mutation.options.onError) return
        handleServerError(error)
      },
    }),
  })
}
