import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { classifyUpstreamResult } from '../../src/lib/pool/upstream-error-policy.mjs'
import { prepareOutboundEnvelope } from '../../src/lib/protocol/outbound-attempt.mjs'
import { finalizeWorkerPayload } from '../../src/lib/transport/go-worker-client.mjs'

openDatabase({ dbPath: ':memory:' })
after(() => closeDatabase())

const SAMPLING_REFUSALS = [
  'temperature may only be set to 1 when thinking is enabled.',
  '`temperature` is not supported for this model',
  'top_p is deprecated for this model',
  'This model does not support top_k sampling',
]

const canonicalBody = () => ({
  model: 'claude-opus-5-5',
  max_tokens: 1024,
  thinking: { type: 'adaptive' },
  temperature: 0.7,
  top_p: 0.9,
  top_k: 40,
  messages: [{ role: 'user', content: 'hi' }],
})

test('an upstream refusing the sampling fields stops without a rewrite', () => {
  for (const message of SAMPLING_REFUSALS) {
    const policy = classifyUpstreamResult({ status: 400, body: { error: { message } } }, {})
    assert.equal(policy.action, 'stop', message)
    assert.equal(policy.reason, 'invalid_request', message)
  }
})

test('caller sampling is forwarded as sent on the HTTP path', () => {
  const out = prepareOutboundEnvelope({
    canonicalBody: canonicalBody(),
    inbound: canonicalBody(),
    identity: {},
    unofficial: true,
    stream: false,
  }).body
  assert.equal(out.temperature, 0.7)
  assert.equal(out.top_p, 0.9)
  assert.equal(out.top_k, 40)
  assert.deepEqual(out.thinking, { type: 'adaptive' })
})

test('the drop retry still removes every sampling field', () => {
  const dropped = prepareOutboundEnvelope({
    canonicalBody: canonicalBody(),
    inbound: canonicalBody(),
    identity: {},
    unofficial: true,
    stream: false,
    dropSampling: true,
  }).body
  assert.equal(Object.hasOwn(dropped, 'temperature'), false)
  assert.equal(Object.hasOwn(dropped, 'top_p'), false)
  assert.equal(Object.hasOwn(dropped, 'top_k'), false)
  assert.deepEqual(dropped.thinking, { type: 'adaptive' })
})

test('caller sampling is forwarded as sent on the CRAG print path', () => {
  const exec = {
    homeDir: '',
    vm: { claude: { mode: 'setup-token' } },
    workerStatus: { runtime_variant: 'crag-v2', capabilities: ['generation_controls_v3'] },
  }
  const payload = (dropSampling) =>
    finalizeWorkerPayload({
      body: canonicalBody(),
      reqHeaders: {},
      exec,
      identity: null,
      routing: {},
      cliHop: true,
      cragPrint: true,
      dropSampling,
    }).body

  const pinned = payload(false)
  assert.equal(pinned.temperature, 0.7)
  assert.equal(pinned.top_p, 0.9)
  assert.equal(pinned.top_k, 40)

  const dropped = payload(true)
  assert.equal(Object.hasOwn(dropped, 'temperature'), false)
  assert.equal(Object.hasOwn(dropped, 'top_p'), false)
  assert.equal(Object.hasOwn(dropped, 'top_k'), false)
  assert.deepEqual(dropped.thinking, { type: 'adaptive' })
})
