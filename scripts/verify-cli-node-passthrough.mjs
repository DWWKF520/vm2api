#!/usr/bin/env node
// Verify that cli-node sends the caller's thinking / tool_choice to the wire.
//
// Drives cli-node directly (no kin-kernel), one process per case, against a local
// fixture upstream that answers 400 to everything, so no quota is used and nothing
// can be mistaken for a successful call. Prints what reached the wire per case.
//
// Usage (Linux x86-64, node >= 18):
//   node scripts/verify-cli-node-passthrough.mjs --cli ./cli-node --mode stock
//   node scripts/verify-cli-node-passthrough.mjs --cli ./cli-node.patched --mode thinking
//   node scripts/verify-cli-node-passthrough.mjs --cli ./cli-node.patched --mode all
//
// --mode is what you EXPECT: stock = cli-node rewrites, thinking = only thinking
// passes through, all = thinking and tool_choice pass through. Exit code 1 when
// any case disagrees.
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}
const cli = path.resolve(arg('--cli', './cli-node'))
const expect = arg('--mode', 'thinking')
if (!['stock', 'thinking', 'all'].includes(expect)) {
  console.error('--mode must be stock, thinking or all')
  process.exit(2)
}

const TOOL = { name: 'get_time', description: 'Get current time', input_schema: { type: 'object', properties: {} } }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const user = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: '请回答ok' }], ...extra })

// [label, request, thinking the wire must carry, tool_choice the wire must carry (optional)]
const rewrite = { type: 'adaptive' }
const CASES = [
  ['opus-5-5   thinking disabled', user('claude-opus-5-5', { thinking: { type: 'disabled' } }), expect === 'stock' ? rewrite : { type: 'disabled' }],
  ['opus-5-5   thinking enabled 500', user('claude-opus-5-5', { thinking: { type: 'enabled', budget_tokens: 500 } }), expect === 'stock' ? rewrite : { type: 'enabled', budget_tokens: 500 }],
  ['opus-5-5   thinking adaptive', user('claude-opus-5-5', { thinking: { type: 'adaptive' } }), { type: 'adaptive' }],
  ['sonnet-5-5 thinking enabled 500', user('claude-sonnet-5-5', { thinking: { type: 'enabled', budget_tokens: 500 } }), expect === 'stock' ? rewrite : { type: 'enabled', budget_tokens: 500 }],
  ['sonnet-5   thinking disabled', user('claude-sonnet-5', { thinking: { type: 'disabled' } }), { type: 'disabled' }],
  ['haiku-4-5  thinking enabled 2048', user('claude-haiku-4-5', { thinking: { type: 'enabled', budget_tokens: 2048 } }), expect === 'all' ? { type: 'enabled', budget_tokens: 2048 } : { type: 'disabled' }],
  ['opus-5-5   tool_choice any', user('claude-opus-5-5', { tools: [TOOL], tool_choice: { type: 'any' } }), { type: 'adaptive', display: 'omitted' }, expect === 'all' ? { type: 'any' } : { type: 'auto' }],
  ['opus-5-5   tool_choice tool', user('claude-opus-5-5', { tools: [TOOL], tool_choice: { type: 'tool', name: TOOL.name } }), { type: 'adaptive', display: 'omitted' }, expect === 'all' ? { type: 'tool', name: TOOL.name } : { type: 'auto' }],
]

const show = (value) => (value === undefined ? '(absent)' : JSON.stringify(value))
let failed = 0

for (const [label, request, wantThinking, wantChoice] of CASES) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'verify-cli-node-'))
  let wire = null
  const upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const messages = req.url.startsWith('/v1/messages')
    if (messages) {
      try {
        wire = JSON.parse(raw)
      } catch {
        wire = { _unparsed: raw.slice(0, 300) }
      }
    }
    res.writeHead(messages ? 400 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'verify: fixture rejects on purpose' } }))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))

  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_NATIVE_SLOTS: '1',
    ANTHROPIC_API_KEY: 'fixture-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    NO_PROXY: '127.0.0.1,localhost',
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']) {
    delete env[key]
  }

  const child = spawn(cli, [], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  const terminal = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ type: '_timeout' }), 30000)
    const finish = (frame) => {
      clearTimeout(timer)
      setTimeout(() => resolve(frame), 300)
    }
    child.once('error', (error) => finish({ type: '_spawn_error', error: String(error) }))
    child.once('exit', (code) => finish({ type: '_exit', code }))
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame.type === 'slot_ready') {
          child.stdin.write(JSON.stringify({ type: 'job_start', job_id: 'verify-job', slot_id: frame.slot_id, request }) + '\n')
        }
        if (frame.type === 'job_done' || frame.type === 'job_error') finish(frame)
      }
    })
  })
  child.kill('SIGKILL')
  upstream.closeAllConnections()
  await new Promise((resolve) => upstream.close(resolve))
  rmSync(home, { recursive: true, force: true })

  const gotThinking = wire ? wire.thinking : undefined
  const gotChoice = wire ? wire.tool_choice : undefined
  const ok = wire !== null && same(gotThinking, wantThinking) && (!wantChoice || same(gotChoice, wantChoice))
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label.padEnd(32)} sent=${show(request.thinking).padEnd(52)} wire=${show(gotThinking)}`)
  if (wantChoice) console.log(`     ${''.padEnd(32)} tool_choice sent=${show(request.tool_choice).padEnd(52)} wire=${show(gotChoice)}`)
  if (!wire) console.log(`     ${''.padEnd(32)} no request reached the fixture; cli-node ended with ${JSON.stringify(terminal)}`)
}

console.log(`\n${path.basename(cli)}  expected=${expect}  ${CASES.length - failed}/${CASES.length} cases as expected`)
process.exit(failed ? 1 : 0)
