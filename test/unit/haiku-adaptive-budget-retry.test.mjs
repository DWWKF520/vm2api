import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { FailoverRunner } from '../../src/lib/pool/failover-runner.mjs'
import { classifyUpstreamResult } from '../../src/lib/pool/upstream-error-policy.mjs'
import { createFailoverMockSchedulerRuntime } from '../helpers/mock-scheduler-runtime.mjs'
import { applyMinMaxTokens } from '../../src/lib/protocol/min-max-tokens.mjs'
import { resetModelPolicy } from '../../src/lib/protocol/model-policy.mjs'
import { prepareCliHopBody } from '../../src/lib/protocol/outbound-attempt.mjs'
import { normalizeThinkingForModel } from '../../src/lib/protocol/thinking.mjs'

openDatabase({ dbPath: ':memory:' })
resetModelPolicy()
after(() => closeDatabase())

const MODEL = 'claude-haiku-4-5-20251001'
const ADAPTIVE_UNSUPPORTED = {
  status: 400,
  terminalState: 'rejected',
  body: {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'adaptive thinking is not supported on this model',
    },
  },
}

function makeHaikuAdaptiveRequest(maxTokens, extra = {}) {
  return {
    model: MODEL,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    messages: [{ role: 'user', content: 'hello' }],
    ...extra,
  }
}

function makeCandidate(id = '1') {
  return {
    ok: true,
    accountId: `account-${id}`,
    vmId: `vm-${id}`,
    selectionReason: 'round_robin',
    waitMs: 0,
    queueWaitMs: 0,
    schedulingMs: 0,
    exec: { homeDir: '' },
    release() {},
  }
}

function makeTestScheduler(candidates) {
  const cooldowns = []
  return {
    cooldowns,
    async selectAndReserve() {
      return candidates[0]
    },
    markSuccess() {},
    markCooldown(candidate, opts) {
      cooldowns.push({ candidate, opts })
    },
    releaseAccountSessions() {},
  }
}

test('adaptive thinking is forwarded unchanged on Haiku 4.5', () => {
  for (const maxTokens of [1024, 2048, 4096]) {
    const input = applyMinMaxTokens(makeHaikuAdaptiveRequest(maxTokens), {})
    assert.equal(input.max_tokens, maxTokens)
    assert.deepEqual(normalizeThinkingForModel(structuredClone(input)).thinking, { type: 'adaptive' })
  }
})

test('an adaptive refusal with no repairable change stops instead of resending', async () => {
  const scheduler = makeTestScheduler([makeCandidate('1')])
  const runner = new FailoverRunner({
    scheduler,
    schedulerRuntime: createFailoverMockSchedulerRuntime({ scheduler }),
  })
  const input = applyMinMaxTokens(makeHaikuAdaptiveRequest(2048), {})
  const hops = []
  const result = await runner.run({
    requestId: 'haiku-adaptive-noop',
    model: MODEL,
    canonicalBody: input,
    applyAttempt: (body) => prepareCliHopBody(body),
    callAttempt: ({ body }) => {
      hops.push(structuredClone(body))
      return { ...ADAPTIVE_UNSUPPORTED, upstreamExecutions: 1 }
    },
  })

  assert.equal(hops.length, 1)
  assert.deepEqual(hops[0].thinking, { type: 'adaptive' })
  assert.equal(result.status, 400)
  assert.equal(result.attemptCount, 1)
  assert.equal(result.policy?.action, 'stop')
  assert.deepEqual(scheduler.cooldowns, [])
})

test('a caller-supplied enabled budget passes through untouched', () => {
  const explicitEnabled = normalizeThinkingForModel({
    model: MODEL,
    max_tokens: 256,
    thinking: { type: 'enabled', budget_tokens: 200 },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(explicitEnabled.thinking.type, 'enabled')
  assert.equal(explicitEnabled.thinking.budget_tokens, 200)
  assert.equal(explicitEnabled.max_tokens, 256)

  const cliHopInitial = prepareCliHopBody(makeHaikuAdaptiveRequest(1024))
  assert.equal(cliHopInitial.thinking.type, 'adaptive')
  assert.equal(cliHopInitial.max_tokens, 1024)
})

test('an adaptive refusal is a plain request stop', () => {
  const policy = classifyUpstreamResult(ADAPTIVE_UNSUPPORTED, {
    model: MODEL,
    requestBody: makeHaikuAdaptiveRequest(2048),
  })
  assert.equal(policy.action, 'stop')
  assert.equal(policy.reason, 'invalid_request')
})
