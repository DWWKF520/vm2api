import { describe, expect, it } from 'vitest'
import type {
  GeminiEnvironment,
  GeminiInventory,
} from '@/features/import/gemini-environments'
import {
  geminiAvailableAccount,
  geminiQuotaUsage,
} from '@/features/overview/gemini-kpi'

/**
 * Gemini environments are not VM slots, so they are counted on their own card.
 * These pin the two numbers it shows: how many environments can serve, and how
 * much of the busiest account's window is spent.
 */

function env(overrides: Partial<GeminiEnvironment> = {}): GeminiEnvironment {
  return {
    id: 'gemini-x',
    slot_code: 'g-01',
    slot_seq: 1,
    name: 'x',
    auth_state: 'authorized',
    auth_method: 'oauth',
    schedulable: true,
    ...overrides,
  } as GeminiEnvironment
}

function inventory(environments: GeminiEnvironment[]): GeminiInventory {
  return { available: true, environments } as GeminiInventory
}

describe('geminiAvailableAccount', () => {
  it('counts authorized and schedulable environments', () => {
    expect(
      geminiAvailableAccount(
        inventory([
          env({ id: 'a' }),
          env({ id: 'b' }),
          env({ id: 'c', auth_state: 'reauth_required' }),
          env({ id: 'd', schedulable: false }),
        ])
      )
    ).toEqual({ usable: 2, total: 4 })
  })

  it('treats a persisted or slot-level unschedulable reason as unusable', () => {
    expect(
      geminiAvailableAccount(
        inventory([
          env({ id: 'a', unschedulable_reason: 'quota_exhausted' }),
          env({ id: 'b', unschedulable: { reason: 'no_credential' } as never }),
          env({ id: 'c' }),
        ])
      )
    ).toEqual({ usable: 1, total: 3 })
  })

  it('reports zero for an empty or missing inventory', () => {
    expect(geminiAvailableAccount(inventory([]))).toEqual({
      usable: 0,
      total: 0,
    })
    expect(geminiAvailableAccount(undefined)).toEqual({ usable: 0, total: 0 })
  })

  it('does not require runtime_ready, which never flips on a kernel-less host', () => {
    // Direct Code Assist turns need no agy, so runtime_ready stays false there.
    const result = geminiAvailableAccount(
      inventory([env({ id: 'a', runtime_ready: false })])
    )
    expect(result.usable).toBe(1)
  })
})

describe('geminiQuotaUsage', () => {
  it('returns the used fraction of the most constrained window', () => {
    const environment = env({
      account: {
        quota_groups: [
          {
            name: 'Gemini Models',
            windows: [
              {
                id: 'w1',
                period: 'weekly',
                remaining_fraction: 0.8,
                reset_at: null,
              },
              {
                id: 'w2',
                period: 'weekly',
                remaining_fraction: 0.25,
                reset_at: null,
              },
            ],
          },
        ],
      } as never,
    })
    // 0.25 remaining is the tightest window, so 75% is spent.
    expect(geminiQuotaUsage(environment)).toBeCloseTo(75, 5)
  })

  it('returns null when no window reports a fraction', () => {
    expect(geminiQuotaUsage(env())).toBeNull()
    expect(
      geminiQuotaUsage(
        env({
          account: {
            quota_groups: [
              {
                name: 'g',
                windows: [
                  { id: 'w', period: 'weekly', remaining_fraction: null },
                ],
              },
            ],
          } as never,
        })
      )
    ).toBeNull()
    expect(geminiQuotaUsage(undefined)).toBeNull()
  })

  it('clamps to 0..100', () => {
    const at = (remaining: number) =>
      geminiQuotaUsage(
        env({
          account: {
            quota_groups: [
              {
                name: 'g',
                windows: [
                  { id: 'w', period: 'weekly', remaining_fraction: remaining },
                ],
              },
            ],
          } as never,
        })
      )
    expect(at(1)).toBe(0)
    expect(at(0)).toBe(100)
    expect(at(-0.5)).toBe(100)
    expect(at(1.5)).toBe(0)
  })
})
