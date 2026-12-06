import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { createGeminiPanelHandler } from '../../src/lib/gemini/routes.mjs'
import { createGeminiSlotPrefs } from '../../src/lib/gemini/slot-prefs.mjs'

// 普通管理员 (manager) may import Gemini accounts for itself. Everything here
// is about the boundary of that permission: what it sees, what it may change,
// and that nobody else's account is reachable in any way.

const testComputersDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-owner-scope-'))
after(() => fs.rmSync(testComputersDir, { recursive: true, force: true }))

const MANAGER_A = { panelUser: 'mgr-a', panelRole: 'manager', panelUserId: 'u-a' }
const MANAGER_B = { panelUser: 'mgr-b', panelRole: 'manager', panelUserId: 'u-b' }
const ADMIN = { panelUser: 'boss', panelRole: 'admin', panelUserId: 'u-admin' }

const ENV_PATH = '/api/panel/gemini/environments'

function fixture() {
  const owners = new Map([
    ['gemini-mine', 'u-a'],
    ['gemini-theirs', 'u-b'],
    ['gemini-platform', null],
  ])
  const envs = new Map(
    [...owners.keys()].map((id) => [
      id,
      {
        id,
        name: id,
        proxy_id: 'px-platform',
        auth_method: 'oauth',
        auth_state: 'authorized',
        models: [],
      },
    ]),
  )
  const hostCalls = []
  let listFailure = null
  const panel = createGeminiPanelHandler({
    json: (_res, status, body) => ({ status, body }),
    readBody: async (req) => req.body,
    computersDir: testComputersDir,
    proxyPool: () => ({
      snapshot: () => ({ proxies: [{ id: 'px-platform', enabled: true, status: 'ok' }] }),
      getProxyByIdWithAuth: () => ({ url: 'socks5h://192.0.2.1:1080' }),
    }),
    geminiSlotPrefs: createGeminiSlotPrefs(),
    geminiOwnersRepo: {
      getOwner: (id) => owners.get(id) ?? null,
      setOwner: (id, owner) => owners.set(id, owner),
      remove: (id) => owners.delete(id),
    },
    geminiScheduler: { clearRestriction() {}, invalidateCatalogCache() {} },
    cragSubscription: {
      hasSyncPending: () => false,
      status: async () => ({
        configured: true,
        active: true,
        product: 'craggemini',
        slot_limit: 1,
        used_slots: 1,
        available_slots: 0,
      }),
    },
    callHost: async (operation, payload = {}) => {
      hostCalls.push([operation, payload.id])
      if (operation === 'list') {
        if (listFailure) throw listFailure
        return { payload_state: 'not_configured', environments: [...envs.values()] }
      }
      if (operation === 'get') {
        const env = envs.get(payload.id)
        if (!env) {
          throw Object.assign(new Error('missing'), { code: 'gemini_environment_not_found', status: 404 })
        }
        return env
      }
      if (operation === 'create') {
        const created = {
          ...envs.get('gemini-mine'),
          id: payload.id || 'gemini-new',
          name: payload.name,
          proxy_id: payload.proxy_id,
          auth_state: 'unverified',
        }
        envs.set(created.id, created)
        return created
      }
      if (operation === 'delete') {
        envs.delete(payload.id)
        return {}
      }
      return {}
    },
  })
  const call = (who, method, pathname, body, search = '') =>
    panel({ method, body, url: `http://localhost${pathname}${search}`, ...who }, { setHeader() {} }, pathname)
  return {
    call,
    envs,
    owners,
    hostCalls,
    failListWith(error) {
      listFailure = error
    },
  }
}

test('a manager sees only its own Gemini accounts, and no platform billing', async () => {
  const f = fixture()
  const mine = await f.call(MANAGER_A, 'GET', '/api/panel/gemini')
  assert.equal(mine.status, 200)
  assert.deepEqual(
    mine.body.data.environments.map((env) => env.id),
    ['gemini-mine'],
  )
  assert.equal('crag_subscription' in mine.body.data, false)

  // Asking for somebody else's filter changes nothing.
  const filtered = await f.call(MANAGER_A, 'GET', '/api/panel/gemini', undefined, '?owner_user_id=u-b')
  assert.deepEqual(
    filtered.body.data.environments.map((env) => env.id),
    ['gemini-mine'],
  )

  // The administrator still sees everything, subscription included.
  const admin = await f.call(ADMIN, 'GET', '/api/panel/gemini')
  assert.equal(admin.body.data.environments.length, 3)
  assert.equal(admin.body.data.crag_subscription.product, 'craggemini')
})

test("another account does not exist for a manager, and the host is never asked about it", async () => {
  const f = fixture()
  const attempts = [
    ['GET', ''],
    ['PATCH', ''],
    ['DELETE', ''],
    ['POST', '/authorization'],
    ['PUT', '/authorization'],
    ['POST', '/disable'],
    ['POST', '/refresh'],
    ['PATCH', '/prefs'],
    ['POST', '/schedulable'],
    ['POST', '/recover'],
    ['GET', '/stats'],
    ['GET', '/health'],
    ['PUT', '/proxy'],
    ['POST', '/proxy/probe'],
    ['POST', '/models'],
    ['POST', '/test-chat'],
  ]
  for (const id of ['gemini-theirs', 'gemini-platform']) {
    for (const [method, suffix] of attempts) {
      f.hostCalls.length = 0
      const out = await f.call(MANAGER_A, method, `${ENV_PATH}/${id}${suffix}`, method === 'GET' ? undefined : {})
      assert.equal(out.status, 404, `manager ${method} ${id}${suffix}`)
      assert.equal(out.body.error.code, 'gemini_environment_not_found')
      assert.deepEqual(f.hostCalls, [], `manager ${method} ${id}${suffix} must not reach the host`)
    }
  }
  // Its own account goes through as before.
  const own = await f.call(MANAGER_A, 'GET', `${ENV_PATH}/gemini-mine`)
  assert.equal(own.status, 200)
})

test('a manager creates Gemini accounts for itself and cannot say otherwise', async () => {
  const f = fixture()
  const base = { name: 'smuggled', proxy_id: 'px-platform', auth_method: 'oauth' }
  for (const body of [
    { ...base, owner_user_id: 'u-b' },
    { ...base, user_id: null },
    { ...base, supplier_id: 'supplier-1' },
  ]) {
    const out = await f.call(MANAGER_A, 'POST', ENV_PATH, body)
    assert.equal(out.status, 403, JSON.stringify(body))
  }
  assert.equal(f.envs.size, 3, 'a refused create must leave nothing behind')

  const created = await f.call(MANAGER_A, 'POST', ENV_PATH, {
    name: 'mine',
    proxy_id: 'px-platform',
    auth_method: 'oauth',
  })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.data.owner_user_id, 'u-a')
  assert.equal(f.owners.get(created.body.data.id), 'u-a')

  // The administrator keeps assigning ownership explicitly.
  const assigned = await f.call(ADMIN, 'POST', ENV_PATH, { ...base, owner_user_id: 'u-b' })
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body))
  assert.equal(assigned.body.data.owner_user_id, 'u-b')
})

test('a manager may describe its own account but not reassign it', async () => {
  const f = fixture()
  for (const body of [
    { user_id: 'u-b' },
    { owner_user_id: null },
    { supplier_id: 'supplier-1' },
    { name: 'looks harmless', user_id: 'u-b' },
  ]) {
    const out = await f.call(MANAGER_A, 'PATCH', `${ENV_PATH}/gemini-mine`, body)
    assert.equal(out.status, 403, JSON.stringify(body))
  }
  assert.equal(f.owners.get('gemini-mine'), 'u-a')

  const renamed = await f.call(MANAGER_A, 'PATCH', `${ENV_PATH}/gemini-mine`, { name: 'renamed' })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
  assert.equal(renamed.body.data.name, 'renamed')

  const reassigned = await f.call(ADMIN, 'PATCH', `${ENV_PATH}/gemini-mine`, { user_id: 'u-b' })
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.body))
})

test('owner, supplier, licence and terminal actions stay closed to a manager even past the ACL', async () => {
  const f = fixture()
  const attempts = [
    ['PATCH', '/owner'],
    ['POST', '/supplier'],
    ['POST', '/terminal-ticket'],
    ['POST', '/usage'],
    ['POST', '/fingerprint/reset'],
    ['GET', '/crag-license'],
    ['POST', '/crag-license/bind'],
    ['POST', '/crag-license/release'],
  ]
  for (const [method, suffix] of attempts) {
    f.hostCalls.length = 0
    const out = await f.call(MANAGER_A, method, `${ENV_PATH}/gemini-mine${suffix}`, method === 'GET' ? undefined : {})
    assert.equal(out.status, 403, `manager ${method} ${suffix}`)
    assert.deepEqual(f.hostCalls, [], `manager ${method} ${suffix} must not reach the host`)
  }
})

test("a host outage replays a manager's own last inventory, never another manager's", async () => {
  const f = fixture()
  // Manager A has a last-good inventory; manager B has not asked yet.
  const warm = await f.call(MANAGER_A, 'GET', '/api/panel/gemini')
  assert.equal(warm.body.data.environments.length, 1)
  f.failListWith(Object.assign(new Error('socket refused'), { code: 'gemini_host_socket_refused', status: 503 }))

  const replayed = await f.call(MANAGER_A, 'GET', '/api/panel/gemini')
  assert.equal(replayed.body.data.stale, true)
  assert.deepEqual(
    replayed.body.data.environments.map((env) => env.id),
    ['gemini-mine'],
  )

  const cold = await f.call(MANAGER_B, 'GET', '/api/panel/gemini')
  assert.equal(cold.body.data.available, false)
  assert.deepEqual(cold.body.data.environments, [])
})
