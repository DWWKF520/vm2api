#!/usr/bin/env node
// What does cli-node put on the wire when the caller omits thinking?
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const arg = (n, f) => {
  const i = process.argv.indexOf(n)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : f
}
const cli = path.resolve(arg('--cli', './cli-node'))

const CASES = [
  ['haiku-4-5  omitted thinking', { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }],
  ['haiku-4-5  disabled', { model: 'claude-haiku-4-5', thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }] }],
  ['haiku-5-5  omitted thinking', { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] }],
  ['haiku-5-5  disabled', { model: 'claude-haiku-5-5', thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }] }],
  ['opus-5-5   enabled 1024', { model: 'claude-opus-5-5', thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: 'hi' }] }],
  ['opus-5-5   max_tokens 999999', { model: 'claude-opus-5-5', max_tokens: 999999, messages: [{ role: 'user', content: 'hi' }] }],
]

for (const [label, request] of CASES) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'sig-'))
  let wire = null
  const up = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (req.url.startsWith('/v1/messages')) {
      try {
        wire = JSON.parse(raw)
      } catch {}
    }
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }))
  })
  await new Promise((r) => up.listen(0, '127.0.0.1', r))

  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_NATIVE_SLOTS: '1',
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${up.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    NO_PROXY: '127.0.0.1,localhost',
  }
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
    delete env[k]

  const child = spawn(cli, [], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 20000)
    const done = () => {
      clearTimeout(timer)
      setTimeout(resolve, 200)
    }
    child.once('error', done)
    child.once('exit', done)
    let buf = ''
    child.stdout.on('data', (c) => {
      buf += c
      let e
      while ((e = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, e)
        buf = buf.slice(e + 1)
        let f
        try {
          f = JSON.parse(line)
        } catch {
          continue
        }
        if (f.type === 'slot_ready')
          child.stdin.write(JSON.stringify({ type: 'job_start', job_id: 'j', slot_id: f.slot_id, request }) + '\n')
        if (f.type === 'job_done' || f.type === 'job_error') done()
      }
    })
  })
  child.kill('SIGKILL')
  up.closeAllConnections()
  await new Promise((r) => up.close(r))
  rmSync(home, { recursive: true, force: true })

  console.log(`=== ${label}`)
  if (!wire) {
    console.log('   no wire')
    continue
  }
  console.log(`   thinking      = ${JSON.stringify(wire.thinking)}`)
  console.log(`   output_config = ${JSON.stringify(wire.output_config)}`)
  console.log(`   max_tokens    = ${wire.max_tokens}`)
}
