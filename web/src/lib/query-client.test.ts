import type { MutationOptions } from '@tanstack/react-query'
import { toast } from 'sonner'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { createQueryClient } from '@/lib/query-client'

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}))

let client: ReturnType<typeof createQueryClient>

beforeEach(() => {
  vi.clearAllMocks()
  client = createQueryClient()
})

afterEach(() => client.clear())

// Runs a mutation the same way useMutation does (cache.build), without React.
function failWith(
  error: unknown,
  options: MutationOptions<void, Error, void> = {}
) {
  return client
    .getMutationCache()
    .build(client, { mutationFn: () => Promise.reject(error), ...options })
    .execute(undefined)
}

it('announces a failed mutation that reports nothing itself', async () => {
  await expect(failWith(new Error('Google 拒绝了这个授权码'))).rejects.toThrow(
    'Google 拒绝了这个授权码'
  )
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('Google 拒绝了这个授权码')
})

it('leaves the announcement to a mutation that brings its own onError', async () => {
  const onError = vi.fn()
  await expect(failWith(new Error('boom'), { onError })).rejects.toThrow('boom')
  expect(onError).toHaveBeenCalledTimes(1)
  expect(toast.error).not.toHaveBeenCalled()
})

it('still announces a mutation whose onError option is left empty', async () => {
  await expect(
    failWith(new Error('boom'), { onError: undefined })
  ).rejects.toThrow('boom')
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('boom')
})

it('stays quiet on 401: the expired panel session is announced on its own path', async () => {
  await expect(failWith(new ApiError('登录已过期', 401))).rejects.toThrow(
    '登录已过期'
  )
  expect(toast.error).not.toHaveBeenCalled()
})

it('falls back to a generic line for a rejection that is not an Error', async () => {
  await expect(failWith('boom')).rejects.toBe('boom')
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('请求失败')
})
