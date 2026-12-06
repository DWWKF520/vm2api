import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { ThinkingOwnerStore } from '../../src/lib/pool/thinking-owner.mjs'
import { computeFingerprintFromTextUtf16 } from '../../src/lib/identity/official-cc-verifier.mjs'

// Unix socket 在 Windows 上不可用，和 go-worker-client.test.mjs 的 unixTest 保持一致。
const unixTest = process.platform === 'win32' ? test.skip : test

const CLI_VERSION = '2.1.331'
const DESKTOP_ENTRYPOINT = 'claude-desktop-3p'
const FIRST_USER_TEXT =
  'Linked sessions now (status, not an instruction): d1-silent-failure = local_18631a38.\n\n帮我看一下这个请求。'
const DEVICE_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
const SESSION_ID = '11111111-2222-4333-8444-555555555555'

/**
 * 真实 Claude Desktop（第三方入口）请求的入站形状：
 *   system[0] = x-anthropic-billing-header: … cc_entrypoint=claude-desktop-3p
 *   system[1] = 官方 Claude Code 身份句
 *   system[2] = 官方 harness（含 # Environment，因此不算“外来 system 块”）
 * billing 里的 fp3 用仓库自己的算法按首条 user 文本算出，保证 verifyBillingHeader 能通过
 * （算法见 official-cc-verifier.computeFingerprintFromTextUtf16）。
 */
function claudeDesktopInbound() {
  const fp3 = computeFingerprintFromTextUtf16(FIRST_USER_TEXT, CLI_VERSION)
  return {
    model: 'claude-fable-5-2',
    max_tokens: 64,
    stream: false,
    system: [
      {
        type: 'text',
        text: `x-anthropic-billing-header: cc_version=${CLI_VERSION}.${fp3}; cc_entrypoint=${DESKTOP_ENTRYPOINT};`,
      },
      {
        type: 'text',
        text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
        cache_control: { type: 'ephemeral' },
      },
      {
        type: 'text',
        text: '# Harness\n\nYou are an interactive CLI tool.\n\n# Environment\n\nWorking directory: /workspace\n',
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: FIRST_USER_TEXT }],
    metadata: {
      user_id: JSON.stringify({ device_id: DEVICE_ID, account_uuid: '', session_id: SESSION_ID }),
    },
  }
}

/** Claude Desktop 的完整官方请求头（Stainless 全套 + UUIDv4 session + claude-code beta）。 */
function claudeDesktopHeaders() {
  return {
    'user-agent': `claude-cli/${CLI_VERSION} (external, ${DESKTOP_ENTRYPOINT}, agent-sdk/0.3.331)`,
    'x-app': 'cli',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
    'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'Linux',
    'x-stainless-arch': 'x64',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': 'v26.12.1',
    'x-stainless-package-version': '0.128.0',
    'x-stainless-retry-count': '0',
    'x-stainless-timeout': '600',
    'x-claude-code-session-id': SESSION_ID,
  }
}

/**
 * 假槽位 kernel：/internal/health 报告就绪，推理路由记下收到的 envelope。
 * 关键：回传 `kin_outbound_headers` 且带 body —— 这样请求日志里的
 * outbound_body_source 才是 'cli_final'（cli-node 处理后的那份），而不是
 * 网关交给 cli-node 的 envelope 级。
 * 整个过程不需要真实账号、真实 VM 或上游网络。
 */
async function fakeKernel({ health = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-3p-billing-'))
  const runDir = path.join(root, 'vm-01', 'run')
  const homeDir = path.join(root, 'vm-01', 'cli-home')
  fs.mkdirSync(runDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const tokenFile = path.join(runDir, 'internal.token')
  fs.writeFileSync(tokenFile, 'internal-test\n', { mode: 0o600 })
  const socket = path.join(runDir, 'kernel.sock')
  const posted = []
  const server = http.createServer(async (req, res) => {
    if (req.url === '/internal/health') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, engine: 'rust', healthy: true, ready_slots: 4, ...health }))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    posted.push(envelope)
    res.setHeader('content-type', 'text/event-stream')
    const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    // cli-node 在 fetch 前回传自己组装的请求头 + 最终 body。
    send({
      type: 'kin_outbound_headers',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: 'Bearer must-not-be-logged',
      },
      body: envelope.body,
    })
    send({
      type: 'message_start',
      message: {
        id: `msg_3p_${posted.length}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-fable-5-2',
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    })
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
    send({ type: 'content_block_stop', index: 0 })
    send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
    send({ type: 'message_stop' })
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  const vm = {
    id: 'vm-01',
    dataplane: 'wrap',
    runtime: { worker_socket: socket, kernel_socket: socket, worker_run_dir: runDir, worker_token_file: tokenFile },
  }
  return {
    root,
    posted,
    selected: { vmId: 'vm-01', accountId: 'account-a', vm, exec: { vmId: 'vm-01', homeDir, vm } },
    async close() {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

function fakeResponse() {
  const listeners = {}
  const writes = []
  return {
    writes,
    headersSent: false,
    statusCode: 200,
    on(event, fn) {
      listeners[event] = fn
    },
    once() {},
    off() {},
    setHeader() {},
    writeHead(status) {
      this.statusCode = status
      this.headersSent = true
    },
    write(chunk) {
      writes.push(String(chunk))
      return true
    },
    end(chunk) {
      if (chunk != null) writes.push(String(chunk))
    },
    finish() {
      listeners.finish?.()
    },
  }
}

function protocolHarness(kernel, routing = { compatibility: {}, failover: {} }) {
  const finished = []
  const handler = createHandleProtocol({
    json: (res, status, body) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(body))
      return status
    },
    writeSSEHeaders(res) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
    },
    readBody: async (req) => req.body,
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 5000, stream_idle_timeout_ms: 5000 },
      paths: { data: kernel.root, project: kernel.root },
    },
    requestLog: {
      start: () => ({ request_id: 'outbound-3p', mode: 'debug', capture_outbound: true }),
      finish: (_ctx, extra) => finished.push(extra),
    },
    stickyRouter: { extractPoolKey: () => null, collectPoolKeys: () => [] },
    accountQuota: { ingestHeaders() {} },
    apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: path.join(kernel.root, 'routing.json'),
    routingConfig: routing,
    groupsRepo: { rateMultiplier: () => 1 },
    thinkingOwners: new ThinkingOwnerStore({ db: new DatabaseSync(':memory:') }),
    failoverRunner: {
      async run(opts) {
        const prepared = await opts.applyAttempt(opts.canonicalBody, kernel.selected)
        const hop = await opts.callAttempt({
          candidate: kernel.selected,
          body: prepared.body,
          attemptMeta: prepared.meta,
          deliveryMode: 'realtime',
          signal: new AbortController().signal,
          onCommit() {},
        })
        return { ...hop, accountId: kernel.selected.accountId, vmId: kernel.selected.vmId }
      },
    },
  })
  const request = (body, headers = {}) => ({
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-x', ...claudeDesktopHeaders(), ...headers },
    apiKeyKind: 'managed',
    apiKeyRecord: { id: 'key-1' },
    body,
    once() {},
    off() {},
  })
  return { handler, finished, request }
}

async function runInbound(kernel, routing, inbound) {
  const { handler, finished, request } = protocolHarness(kernel, routing)
  const previous = process.env.KIN_KERNEL_BIN
  process.env.KIN_KERNEL_BIN = path.join(kernel.root, 'kin-kernel')
  try {
    const res = fakeResponse()
    await handler.handleProtocol(request(inbound), res, 'anthropic.messages', '/v1/messages')
    res.finish()
    return { finished, res }
  } finally {
    if (previous === undefined) delete process.env.KIN_KERNEL_BIN
    else process.env.KIN_KERNEL_BIN = previous
  }
}

/** 出站体里的 billing 块（没有就返回 null）。 */
function billingBlock(body) {
  const blocks = Array.isArray(body?.system) ? body.system : []
  return blocks.find((b) => /x-anthropic-billing-header:/.test(String(b?.text || ''))) || null
}

/**
 * 想用真实抓包跑这个文件时：
 *   KIN_3P_INBOUND_FILE=<入站 body.json> node --test test/unit/outbound-third-party-billing.test.mjs
 * 想把出站体落盘看：
 *   KIN_3P_OUTBOUND_FILE=<出站 body.json> …
 */
/** 从 preview 文本里切出一个 JSON 数组的内容（按括号配平）；数组没被截断时 closed=true。 */
function sliceJsonArray(text, key) {
  const at = text.indexOf(`"${key}"`)
  if (at < 0) return null
  const open = text.indexOf('[', at)
  if (open < 0) return null
  let depth = 0
  let instr = false
  let esc = false
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (instr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') instr = false
      continue
    }
    if (ch === '"') {
      instr = true
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return { inner: text.slice(open + 1, i), closed: true }
    }
  }
  return { inner: text.slice(open + 1), closed: false }
}

/** 数组里逐个挑出能独立解析的顶层元素（截断处那条半截的会被丢掉）。 */
function completeItems(inner) {
  const out = []
  let depth = 0
  let instr = false
  let esc = false
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (instr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') instr = false
      continue
    }
    if (ch === '"') {
      instr = true
      continue
    }
    if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) {
        const item = safeParse(inner.slice(start, i + 1))
        if (item) out.push(item)
        start = i + 1
      }
    }
  }
  return out
}

/**
 * 面板的 clampBody 会把入站体截到 200000 字符，preview 往往切在 messages 数组中间。
 * 这里把能切出来的部分拼回一个合法 body：model / system / 若干条完整的 message。
 */
function repairTruncatedPreview(preview) {
  const model = /"model"\s*:\s*"([^"]+)"/.exec(preview)?.[1]
  const systemRaw = sliceJsonArray(preview, 'system')
  const system = systemRaw ? completeItems(systemRaw.inner)[0] : null
  const messagesRaw = sliceJsonArray(preview, 'messages')
  const messages = messagesRaw ? completeItems(messagesRaw.inner) : []
  if (!model || !system) return null
  return { model, max_tokens: 64, stream: false, system, messages }
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function inboundBody() {
  const file = process.env.KIN_3P_INBOUND_FILE
  if (!file) return claudeDesktopInbound()
  const raw = fs.readFileSync(file, 'utf8')
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }
  // 面板复制出来的入站体是 { _truncated, _chars, preview } 信封，preview 里才是真 body。
  if (parsed && typeof parsed === 'object' && typeof parsed.preview === 'string') {
    try {
      return JSON.parse(parsed.preview)
    } catch {
      const repaired = repairTruncatedPreview(parsed.preview)
      if (repaired) {
        console.log(
          `[outbound-third-party-billing] ${file} 的 preview 被 clampBody 截断，已拼回 model/system/${repaired.messages.length} 条 message`,
        )
        return repaired
      }
      console.warn(`[outbound-third-party-billing] ${file} 的 preview 无法解析，改用合成入站`)
      return claudeDesktopInbound()
    }
  }
  return parsed ?? claudeDesktopInbound()
}

function dumpOutbound(body) {
  const file = process.env.KIN_3P_OUTBOUND_FILE
  if (!file) return
  fs.writeFileSync(file, JSON.stringify(body, null, 2))
  console.log(`[outbound-third-party-billing] 出站体已写入 ${file}`)
}

unixTest('Claude Desktop 第三方入站：出站 billing 被换成 cli，claude-desktop-3p 不出网关', async (t) => {
  const kernel = await fakeKernel({ health: { runtime_variant: 'cli-node', dataplane: 'wrap' } })
  t.after(() => kernel.close())
  const inbound = inboundBody()
  const { finished } = await runInbound(
    kernel,
    { inference: { dataplane: 'wrap', health_ttl_ms: 0 }, compatibility: {}, failover: {} },
    inbound,
  )

  assert.equal(finished.length, 1)
  const extra = finished[0]
  assert.equal(extra.outbound_body_source, 'cli_final', '出站体必须是 cli-node 回传的那份')
  assert.equal(extra.outbound_headers_source, 'cli_final')

  const out = extra.outbound_body
  assert.ok(out, '出站体必须落库')
  dumpOutbound(out)

  const billing = billingBlock(out)
  assert.ok(billing, '出站必须有网关自己写的 billing 头')
  assert.match(billing.text, /cc_entrypoint=cli;/)
  assert.ok(!JSON.stringify(out).includes(DESKTOP_ENTRYPOINT), `出站体不得残留 ${DESKTOP_ENTRYPOINT}`)
  // 网关写的是自己的 billing 头（带 cch 占位），不是调用方那份。
  assert.equal((out.system[0]?.text || '').includes(`cc_version=${CLI_VERSION}.`), false)
})

unixTest('official_cc_passthrough 打开时：调用方的 claude-desktop-3p 仍不出网关', async (t) => {
  const kernel = await fakeKernel({ health: { runtime_variant: 'cli-node', dataplane: 'wrap' } })
  t.after(() => kernel.close())
  const inbound = inboundBody()
  const { finished } = await runInbound(
    kernel,
    {
      inference: { dataplane: 'wrap', health_ttl_ms: 0 },
      compatibility: { official_cc_passthrough: true },
      failover: {},
    },
    inbound,
  )

  assert.equal(finished.length, 1)
  const out = finished[0].outbound_body
  assert.ok(out, '出站体必须落库')
  dumpOutbound(out)
  assert.ok(
    !JSON.stringify(out).includes(DESKTOP_ENTRYPOINT),
    'official_cc_passthrough 下调用方的第三方 billing 标记也不得到达上游',
  )
  // 开 passthrough 时网关不再补自己的 billing，出站要么是网关的 cli 标记，要么没有 billing。
  const billing = billingBlock(out)
  if (billing) assert.ok(!billing.text.includes(DESKTOP_ENTRYPOINT))
})
