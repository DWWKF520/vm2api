import { useQuery } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import type {
  GeminiEnvironment,
  GeminiInventory,
} from '@/features/import/gemini-environments'
import { geminiInventoryOptions } from '@/features/import/gemini-environments'
import { KpiCard } from './kpi-card'

/**
 * Gemini environments are not VM slots: they live in the host service, are not
 * provisioned as containers, and their quota is reported per account window
 * rather than as a pool-wide 5h peak. Folding them into the VM KPIs would make
 * "available accounts", "running VMs" and "5h quota" mean two things at once,
 * so they get their own card with their own denominator.
 */
export function geminiAvailableAccount(
  inventory: GeminiInventory | undefined
): {
  usable: number
  total: number
} {
  const environments = inventory?.environments || []
  // A kernel-less host serves turns over Code Assist, so `runtime_ready` never
  // flips true there; schedulability is the honest signal in both modes.
  const usable = environments.filter(
    (environment) =>
      environment.auth_state === 'authorized' &&
      environment.schedulable !== false &&
      !environment.unschedulable_reason &&
      !environment.unschedulable?.reason
  ).length
  return { usable, total: environments.length }
}

/** The most constrained weekly window, as a "used" percentage; null when unknown. */
export function geminiQuotaUsage(
  environment: GeminiEnvironment | undefined
): number | null {
  const groups = environment?.account?.quota_groups || []
  let remaining: number | null = null
  for (const group of groups) {
    for (const window of group.windows || []) {
      if (typeof window.remaining_fraction !== 'number') continue
      if (remaining === null || window.remaining_fraction < remaining) {
        remaining = window.remaining_fraction
      }
    }
  }
  if (remaining === null) return null
  return Math.max(0, Math.min(100, (1 - remaining) * 100))
}

export function GeminiKpi({ enabled }: { enabled: boolean }) {
  const inventory = useQuery({ ...geminiInventoryOptions(), enabled })
  const data = inventory.data
  if (!enabled || !data?.available) return null
  const { usable, total } = geminiAvailableAccount(data)
  // Report the busiest environment's window so the number matches what that
  // account will actually block on, mirroring the VM card's "peak" idiom.
  let usage: number | null = null
  for (const environment of data.environments || []) {
    const one = geminiQuotaUsage(environment)
    if (one === null) continue
    if (usage === null || one > usage) usage = one
  }
  return (
    <KpiCard
      icon={Sparkles}
      label='Gemini 环境'
      value={
        <>
          {usable}
          <small className='ml-1 text-[13px] font-medium text-muted-foreground'>
            / {total}
          </small>
        </>
      }
      hint={
        usage === null
          ? '分母：Gemini 环境（宿主服务质量，非 VM 槽）'
          : `分母：Gemini 环境 · 额度已用 ${usage.toFixed(0)}%`
      }
      ringPct={total ? (usable / total) * 100 : 0}
      tone='good'
    />
  )
}
