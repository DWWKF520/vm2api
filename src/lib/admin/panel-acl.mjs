import { cragShopRoute, geminiCragShopRoute } from './crag-shop.mjs'

/**
 * Panel RBAC.
 *
 *   admin    — full console + user management
 *   manager  — 普通管理员：the VMs, proxies and Gemini accounts it owns + import;
 *              no platform-wide data, and no API-key management
 *   super    — overview / cluster / logs / statistics + VM page (schedule only)
 *   user     — tenant: vm (view, no reauth) / keys / billing / logs / statistics
 */

export const PANEL_VIEWS = [
  'overview',
  'cluster',
  'vm',
  'import',
  'pools',
  'specs',
  'proxies',
  'models',
  'risk',
  'system',
  'keys',
  'api',
  'anthropic',
  'logs',
  'statistics',
  'database',
  'settings',
  'users',
  'wrap',
  'billing',
  'crag-subscription',
]

// 订阅 CRAG（含 CRAG 商城）只对超级管理员开放：租户/普通管理员/运维都不再看到入口。
const ROLE_VIEWS = {
  user: ['vm', 'keys', 'billing', 'logs', 'statistics'],
  manager: ['vm', 'import', 'proxies', 'billing', 'logs', 'statistics'],
  super: ['overview', 'cluster', 'logs', 'statistics', 'vm'],
  admin: PANEL_VIEWS.slice(),
}

const ROLE_CAPS = {
  user: ['panel.read', 'vm.read', 'vm.schedule', 'vm.create', 'keys.write', 'billing.read'],
  manager: ['panel.read', 'vm.read', 'vm.schedule', 'vm.create', 'vm.import', 'vm.write', 'billing.read'],
  super: ['panel.read', 'vm.read', 'vm.schedule'],
  admin: ['*'],
}

export function normalizePanelRole(role) {
  const r = String(role || '')
    .trim()
    .toLowerCase()
  if (r === 'admin' || r === 'super' || r === 'manager' || r === 'user') return r
  return 'user'
}

/** Roles whose resource visibility is narrowed to the VMs they own. */
export function isOwnerScopedRole(role) {
  const r = normalizePanelRole(role)
  return r === 'user' || r === 'manager'
}

export function viewsForRole(role) {
  return (ROLE_VIEWS[normalizePanelRole(role)] || ROLE_VIEWS.user).slice()
}

export function capabilitiesForRole(role) {
  return (ROLE_CAPS[normalizePanelRole(role)] || ROLE_CAPS.user).slice()
}

export function hasCapability(role, cap) {
  const caps = capabilitiesForRole(role)
  return caps.includes('*') || caps.includes(cap)
}

export function canViewPage(role, view) {
  return viewsForRole(role).includes(view)
}

export function panelIdentity(req) {
  if (req?.apiKeyKind === 'master') {
    return { user: 'master', role: 'admin', source: 'master_key' }
  }
  return {
    user: req?.panelUser || null,
    role: normalizePanelRole(req?.panelRole || 'user'),
    source: 'session',
  }
}

const USER_EXACT_GET = new Set([
  '/api/panel/me',
  '/api/panel/onboarding',
  '/api/panel/vms',
  '/api/panel/vms/create-options',
  '/api/panel/credentials/lifecycles',
  '/api/panel/credentials/lifecycles/events',
  '/api/panel/pool/stream',
  '/api/panel/api-keys',
  '/api/panel/request-logs',
  '/api/panel/request-logs/export',
  '/api/panel/request-logs/stats',
  '/api/panel/billing',
  '/api/panel/test-schedule/default',
  '/api/panel/test-models',
])

const USER_EXACT_POST = new Set(['/api/panel/vms/create', '/api/panel/test-schedule/sync'])

const USER_VM_DENIED = new Set([
  'fleet-status',
  'fleet-update',
  'create-options',
  'reconcile-fingerprints',
  'official-cc-bootstrap',
  'wrap-cli',
  'reset-fingerprint',
  'reconcile-fingerprint',
  'seed-settings',
  'owner',
])

function isRequestLogPath(path) {
  return (
    path === '/api/panel/request-logs' ||
    path === '/api/panel/request-logs/export' ||
    path === '/api/panel/request-logs/stats' ||
    /^\/api\/panel\/request-logs\/[^/]+$/.test(path) ||
    /^\/api\/panel\/request-logs\/[^/]+\/attempts$/.test(path)
  )
}

/** Scrolling log page + statistics: read-only, owner-scoped server-side for `user`. */
const LOG_STATS_GET = new Set([
  '/api/panel/usage-logs',
  '/api/panel/usage-logs/summary',
  '/api/panel/usage-logs/filter-options',
  '/api/panel/usage-logs/session-suggestions',
  '/api/panel/usage-logs/active-sessions',
  '/api/panel/usage-logs/overview',
  '/api/panel/statistics',
  '/api/panel/statistics/leaderboard',
])

function isSuperVmRead(path) {
  if (path === '/api/panel/vms/fleet-status' || path === '/api/panel/vms/create-options') return false
  return /^\/api\/panel\/vms\/[^/]+$/.test(path)
}

function isSuperSchedule(method, path) {
  if (method !== 'POST') return false
  return (
    /^\/api\/panel\/vms\/[^/]+\/schedulable$/.test(path) ||
    /^\/api\/panel\/vms\/[^/]+\/cooldown\/clear$/.test(path) ||
    /^\/api\/panel\/vms\/[^/]+\/circuit\/reset$/.test(path)
  )
}

function userVmPathAllowed(method, path) {
  const m = path.match(/^\/api\/panel\/vms\/([^/]+)(?:\/(.*))?$/)
  if (!m) return false
  const id = m[1]
  const rest = m[2] || ''
  const head = rest.split('/')[0] || ''
  if (USER_VM_DENIED.has(id) || USER_VM_DENIED.has(head) || rest.startsWith('wrap-cli')) return false
  if (method === 'GET') {
    if (!rest) return true
    if (rest === 'oauth/credential' || rest === 'package') return false
    return (
      rest === 'test-schedule' ||
      rest === 'probe' ||
      rest === 'count-tokens' ||
      rest === 'test-chat' ||
      rest === 'diagnose' ||
      rest === 'official-cc-bootstrap'
    )
  }
  if (method === 'POST') {
    if (id === 'create') return true
    if (!rest) return false
    if (head === 'official-cc-bootstrap' || head === 'wrap-cli' || head === 'reset-fingerprint') return false
    if (head === 'owner') return false
    return (
      rest === 'schedulable' ||
      rest === 'cooldown/clear' ||
      rest === 'circuit/reset' ||
      rest === 'usage/query' ||
      rest === 'probe' ||
      rest === 'test-chat' ||
      rest === 'count-tokens' ||
      rest === 'start' ||
      rest === 'stop' ||
      rest === 'auto-stop/cancel' ||
      rest === 'recover' ||
      rest === 'openai-quota/refresh' ||
      rest === 'openai-quota/reset' ||
      rest === 'claude-reset/query' ||
      rest === 'claude-reset/redeem'
    )
  }
  if (method === 'PUT') return rest === 'test-schedule'
  if (method === 'DELETE') return rest === 'test-schedule'
  return false
}

function userProxyPathAllowed() {
  return false
}

/**
 * 普通管理员：租户白名单之外，额外开放导入流程要用的 VM/代理接口。
 * 归属校验由 panel-tenant / panel-routes 在 handler 里完成。
 */
function managerVmPathAllowed(method, path) {
  if (userVmPathAllowed(method, path)) return true
  const m = path.match(/^\/api\/panel\/vms\/([^/]+)(?:\/(.*))?$/)
  if (!m) return false
  const id = m[1]
  const rest = m[2] || ''
  if (id === 'import' || id === 'package') return method === 'POST' && !rest
  if (USER_VM_DENIED.has(id)) return false
  if (method === 'GET') return rest === 'official-cc-bootstrap' || rest === 'oauth/credential'
  if (method === 'PUT' && rest === 'oauth/credential') return true
  if (method === 'POST') {
    return (
      id === 'create' ||
      rest === 'official-cc-bootstrap' ||
      rest === 'oauth/generate-auth-url' ||
      rest === 'oauth/exchange-code' ||
      rest === 'credential/clear'
    )
  }
  if (method === 'DELETE') return !rest
  return false
}

/**
 * 普通管理员管理自己导入的代理：增删改、测通、测地理、启停、绑/解绑自己的槽位。
 * 代理池设置、批量探测和本地代理是平台级的，仍只属于管理员。按 id 寻址的
 * 接口都先过面板入口的 denyIfUserMissesProxy，别人的代理一律 404。
 */
function managerProxyPathAllowed(method, path) {
  if (method === 'GET' && path === '/api/panel/proxies') return true
  if (method === 'POST' && path === '/api/panel/proxies/import') return true
  if (
    method === 'POST' &&
    /^\/api\/panel\/proxies\/[^/]+\/(?:bind|unbind|probe|geo|enable|disable|reveal)$/.test(path)
  )
    return true
  if (method === 'DELETE' && /^\/api\/panel\/proxies\/[^/]+$/.test(path)) return true
  // `[^/]+` also matches "config", and the pool settings route shares the method.
  return method === 'PUT' && /^\/api\/panel\/proxies\/(?!config$)[^/]+$/.test(path)
}

/**
 * 普通管理员导入 Gemini：只开放「自己名下的环境」这一层。归属校验由
 * gemini/routes.mjs 在 handler 里完成，别人的环境一律 404。平台级接口——全局
 * 配置、守护进程、CRAG 订阅与席位、内核、指纹重置、用量探测、属主与供应商
 * 指派——不在其中。交互式终端和虚拟机的 shell 一样不对普通管理员开放。
 */
const MANAGER_GEMINI_ENV_ACTIONS = new Set([
  '', // the environment itself: GET / PATCH / DELETE
  'authorization',
  'concurrency',
  'disable',
  'refresh',
  'schedulable',
  'prefs',
  'recover',
  'health',
  'stats',
  'proxy',
  'proxy/probe',
  'models',
  'test-chat',
])
const GEMINI_ENVIRONMENTS_PREFIX = '/api/panel/gemini/environments/'

function managerGeminiPathAllowed(method, path) {
  if (method === 'GET' && path === '/api/panel/gemini') return true
  if (method === 'POST' && path === '/api/panel/gemini/environments') return true
  // Only what sits under the environments collection is addressable; anything
  // else on this prefix is a platform route.
  if (!path.startsWith(GEMINI_ENVIRONMENTS_PREFIX)) return false
  const rest = path.slice(GEMINI_ENVIRONMENTS_PREFIX.length)
  const sep = rest.indexOf('/')
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sep === -1 ? rest : rest.slice(0, sep))) return false
  const parts = (sep === -1 ? '' : rest.slice(sep + 1)).split('/')
  // `proxy/probe` is one action that happens to contain a slash.
  const slashed = parts.length > 1 ? `${parts[0]}/${parts[1]}` : null
  const action = slashed && MANAGER_GEMINI_ENV_ACTIONS.has(slashed) ? slashed : parts[0]
  // The environment itself only answers GET / PATCH / DELETE.
  if (action === '' && !['GET', 'PATCH', 'DELETE'].includes(method)) return false
  if (!MANAGER_GEMINI_ENV_ACTIONS.has(action)) return false
  // Below an action only a test-chat run is ever addressed (status / cancel).
  const below = parts.slice(action.includes('/') ? 2 : 1).filter(Boolean)
  return below.length === 0 || (action === 'test-chat' && below.length === 1)
}

function isManagerAllowed(method, path) {
  // API keys are issued by administrators: the console has no keys page for
  // this role, and the endpoints are closed to match.
  if (path.startsWith('/api/panel/api-keys')) return false
  if (isUserAllowed(method, path)) return true
  // 账号额度/消耗：handler 按 owner 收窄到自己的槽位。
  if (method === 'GET' && path === '/api/panel/usage') return true
  if (path.startsWith('/api/panel/vms')) return managerVmPathAllowed(method, path)
  if (path.startsWith('/api/panel/proxies')) return managerProxyPathAllowed(method, path)
  if (path === '/api/panel/gemini' || path.startsWith('/api/panel/gemini/'))
    return managerGeminiPathAllowed(method, path)
  return false
}

function userKeyPathAllowed(method, path) {
  if (path === '/api/panel/api-keys') return method === 'GET' || method === 'POST'
  if (/^\/api\/panel\/api-keys\/[^/]+$/.test(path)) return method === 'GET' || method === 'PATCH' || method === 'DELETE'
  if (/^\/api\/panel\/api-keys\/[^/]+\/reveal$/.test(path) && method === 'POST') return true
  if (/^\/api\/panel\/api-keys\/[^/]+\/stats$/.test(path) && method === 'GET') return true
  if (/^\/api\/panel\/api-keys\/[^/]+\/reset-quota$/.test(path) && method === 'POST') return true
  // The handler already 404s keys the tenant does not own (denyIfUserMissesKey).
  if (/^\/api\/panel\/api-keys\/[^/]+\/rotate$/.test(path) && method === 'POST') return true
  return false
}

function isUserAllowed(method, path) {
  const m = String(method || 'GET').toUpperCase()
  const p = String(path || '')
  if (m === 'GET' && (USER_EXACT_GET.has(p) || isRequestLogPath(p) || LOG_STATS_GET.has(p))) return true
  if (m === 'PUT' && p === '/api/panel/onboarding') return true
  if (m === 'POST' && USER_EXACT_POST.has(p)) return true
  if (p.startsWith('/api/panel/vms')) return userVmPathAllowed(m, p)
  if (m === 'POST' && /^\/api\/panel\/gemini\/environments\/[^/]+\/auto-stop\/cancel$/.test(p)) return true
  if (p.startsWith('/api/panel/proxies')) return userProxyPathAllowed(m, p)
  if (p.startsWith('/api/panel/api-keys')) return userKeyPathAllowed(m, p)
  return false
}

export function authorizePanelRoute(method, path, role) {
  const r = normalizePanelRole(role)
  if (r === 'admin') return { ok: true, role: r }
  const m = String(method || 'GET').toUpperCase()
  const p = String(path || '')

  // 订阅 CRAG 商城只对超级管理员开放；租户的免登录购买入口（/crag-shop/device）
  // 不走这里，由 panel-routes 单独处理。
  const shopRoute = cragShopRoute(m, p) ?? geminiCragShopRoute(m, p)
  if (shopRoute) {
    return { ok: false, role: r, code: 'forbidden', message: '只有超级管理员可以管理 CRAG 订阅' }
  }

  if (/^\/api\/panel\/vms\/[^/]+\/migration(?:\/|$)/.test(p)) {
    return { ok: false, role: r, code: 'forbidden', message: '只有管理员可以迁移槽位' }
  }

  // Kernel cache, license inventory and installation are operator-only, like /wrap-cli.
  if (p === '/api/panel/artifacts' || p.startsWith('/api/panel/artifacts/')) {
    return { ok: false, role: r, code: 'forbidden', message: '只有管理员可以管理制品下载' }
  }
  if (p === '/api/panel/kernels' || p.startsWith('/api/panel/kernels/')) {
    return { ok: false, role: r, code: 'forbidden', message: '只有管理员可以管理内核' }
  }
  // Problem-request evidence holds full request bodies; operator-only.
  if (p === '/api/panel/evidence' || p.startsWith('/api/panel/evidence/')) {
    return { ok: false, role: r, code: 'forbidden', message: '只有管理员可以查看问题请求证据' }
  }
  if (p === '/api/panel/test-schedule/default' && m === 'PUT') {
    return { ok: false, role: r, code: 'forbidden', message: '当前权限无法执行此操作' }
  }
  // Gemini `/usage` probe status, batch trigger, and per-environment probe are admin-only
  // (mirrors `/api/panel/usage-probe` and `/api/panel/gemini/environments/*`).
  if (p === '/api/panel/gemini/usage-probe' || /^\/api\/panel\/gemini\/environments\/[^/]+\/usage$/.test(p)) {
    return { ok: false, role: r, code: 'forbidden', message: '当前权限无法执行此操作' }
  }

  if (r === 'user' && isUserAllowed(m, p)) return { ok: true, role: r }
  if (r === 'manager' && isManagerAllowed(m, p)) return { ok: true, role: r }
  if (p === '/api/panel/onboarding' && (m === 'GET' || m === 'PUT')) return { ok: true, role: r }
  if (
    r === 'super' &&
    m === 'GET' &&
    (p === '/api/panel/dashboard' ||
      p === '/api/panel/usage' ||
      p === '/api/panel/vms' ||
      p === '/api/panel/credentials/lifecycles' ||
      p === '/api/panel/credentials/lifecycles/events' ||
      p === '/api/panel/pool/stream' ||
      p === '/api/panel/cluster/nodes' ||
      p === '/api/panel/cluster/local' ||
      p === '/api/panel/test-models' ||
      isRequestLogPath(p) ||
      LOG_STATS_GET.has(p))
  ) {
    return { ok: true, role: r }
  }
  if (r === 'super' && m === 'GET' && isSuperVmRead(p)) return { ok: true, role: r }
  if (r === 'super' && isSuperSchedule(m, p)) return { ok: true, role: r }

  return {
    ok: false,
    role: r,
    code: 'forbidden',
    message: '当前权限无法执行此操作',
  }
}

export function mePayload(req) {
  const ident = panelIdentity(req)
  return {
    user: ident.user,
    // The account's own id -- what `owner_user_id` on slots and proxies
    // carries, and what the owner-scoped parts of the console filter by.
    ...(req?.panelUserId ? { user_id: String(req.panelUserId) } : {}),
    role: ident.role,
    views: viewsForRole(ident.role),
    capabilities: capabilitiesForRole(ident.role),
    vm_create_quota: Number(req?.panelVmCreateQuota) || 0,
  }
}
