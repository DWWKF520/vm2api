#!/usr/bin/env node
// Show exactly which thinking blocks and signatures cli-node puts on the wire.
// Drives the CLI directly against a local fixture that rejects on purpose, so the
// request never reaches Anthropic and no quota is used.
//
//   node scripts/verify-cli-node-signature.mjs --cli ./cli-node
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

const CASES = [
  [
    'short signature abcd',
    [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'draft', signature: 'abcd' },
          { type: 'text', text: 'ok' },
        ],
      },
      { role: 'user', content: 'continue' },
    ],
  ],
  [
    'no signature',
    [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'draft' }, { type: 'text', text: 'ok' }] },
      { role: 'user', content: 'continue' },
    ],
  ],
  [
    'long signature',
    [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'draft', signature: 'sig_' + 'a'.repeat(80) },
          { type: 'text', text: 'ok' },
        ],
      },
      { role: 'user', content: 'continue' },
    ],
  ],
]

const describe = (messages) =>
  (messages || []).map((m, i) => {
    const blocks = Array.isArray(m.content) ? m.content : []
    const kinds = blocks.map((b) => {
      if (b?.type === 'thinking') {
        const sig = b.signature === undefined ? '(absent)' : JSON.stringify(b.signature)
        return `thinking{sig=${sig.length > 16 ? sig.slice(0, 14) + '…' : sig}}`
      }
      return b?.type || '?'
    })
    return `      msg[${i}] ${m.role}: ${kinds.join(', ') || '(empty)'}`
  })

for (const [label, messages] of CASES) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'verify-signature-'))
  let wire = null
  const upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.url.startsWith('/v1/messages')) {
      try {
        wire = JSON.parse(raw)
      } catch {
        wire = { _unparsed: raw.slice(0, 200) }
      }
    }
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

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
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[key]

  const child = spawn(cli, [], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  const request = { model: 'claude-opus-5-5', max_tokens: 32, messages }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 25000)
    const done = () => {
      clearTimeout(timer)
      setTimeout(resolve, 250)
    }
    child.once('error', done)
    child.once('exit', done)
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
          child.stdin.write(JSON.stringify({ type: 'job_start', job_id: 'sig-job', slot_id: frame.slot_id, request }) + '\n')
        }
        if (frame.type === 'job_done' || frame.type === 'job_error') done()
      }
    })
  })
  child.kill('SIGKILL')
  upstream.closeAllConnections()
  await new Promise((r) => upstream.close(r))
  rmSync(home, { recursive: true, force: true })

  console.log(`=== ${label}`)
  if (!wire) {
    console.log('      no request reached the fixture')
    continue
  }
  console.log(describe(wire.messages).join('\n'))
  console.log(`      thinking field: ${JSON.stringify(wire.thinking)}`)
}
