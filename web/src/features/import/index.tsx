import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearch } from '@tanstack/react-router'
import { VIEW_TITLES } from '@/config/nav'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PageHeader } from '@/components/page-header'
import { SectionSkeleton } from '@/components/page-skeletons'
import { QueryGate } from '@/components/query-gate'
import { meQueryOptions } from '@/features/auth/queries'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { vmsListQueryOptions } from '@/features/vm/queries'
import { vmPermsFor } from '@/features/vm/vm-perms'
import { GeminiEnvironments } from './gemini-environments'
import { OnboardFlow } from './onboard-flow'
import { VmPackageImportCard } from './vm-package-card'

export function ImportPage() {
  const me = useQuery(meQueryOptions())
  const isAdmin = me.data?.role === 'admin'
  // 普通管理员也能导入 Gemini：只导入到自己名下，归属校验在网关。
  const canImportGemini = vmPermsFor(me.data?.role).gemini
  // 普通管理员没有 overview 权限，改用按 owner 裁剪的 /vms 列表做加载门禁。
  const dash = useQuery({ ...dashboardQueryOptions(), enabled: isAdmin })
  const list = useQuery({
    ...vmsListQueryOptions(),
    enabled: !!me.data && !isAdmin,
  })
  const gate = isAdmin ? dash : list
  const requested = useSearch({
    from: '/_authenticated/import',
    select: (search) => search.tab,
  })
  const [selected, setSelected] = useState<{
    requested?: string
    tab: string
  }>()
  const tab =
    selected && selected.requested === requested
      ? selected.tab
      : requested || 'onboard'
  return (
    <PageHeader
      title={VIEW_TITLES.import}
      description='从一台空槽到可调度：建槽、绑出口、导入账号、初装。'
    >
      <Tabs
        value={tab === 'gemini' && !canImportGemini ? 'onboard' : tab}
        onValueChange={(tab) => setSelected({ requested, tab })}
        className='max-w-6xl gap-6'
      >
        <TabsList>
          <TabsTrigger value='onboard'>上线一台</TabsTrigger>
          <TabsTrigger value='package'>导入 JSON 包</TabsTrigger>
          {canImportGemini ? (
            <TabsTrigger value='gemini'>Gemini</TabsTrigger>
          ) : null}
        </TabsList>
        <TabsContent value='onboard'>
          <QueryGate
            loading={!me.data || gate.isLoading}
            error={me.error || gate.error}
            skeleton={
              <SectionSkeleton
                titleWidth='w-28'
                showDescription={false}
                rows={8}
              />
            }
          >
            <OnboardFlow />
          </QueryGate>
        </TabsContent>
        <TabsContent value='package' className='max-w-2xl'>
          <VmPackageImportCard />
        </TabsContent>
        {canImportGemini ? (
          <TabsContent value='gemini'>
            <GeminiEnvironments />
          </TabsContent>
        ) : null}
      </Tabs>
    </PageHeader>
  )
}
