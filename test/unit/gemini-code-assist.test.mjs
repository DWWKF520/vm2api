import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ANTIGRAVITY_USER_AGENT,
  buildCodeAssistRequestId,
  codeAssistStepOf,
  fetchCodeAssistModels,
  openCodeAssistStream,
  wrapCodeAssistRequest,
} from '../../src/lib/gemini/code-assist.mjs'

/**
 * These lock the wire contract of the Node-side Code Assist path. The shape was
 * taken from the official Antigravity client, so the assertions double as a
 * record of what the upstream actually accepts.
 */

const BODY = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
const REQ_ID = 'agent/abc/1790410048596/deadbeef/1'

test('request id follows the official five-segment form', () => {
  const id = buildCodeAssistRequestId('a89a2006-72b4-470d-8282-3f1e4c88dc29', 14, 1790410048596)
  assert.match(id, /^agent\/[A-Za-z0-9-]{1,64}\/[0-9]{13}\/[A-Za-z0-9-]{1,64}\/[0-9]{1,10}$/)
  assert.ok(id.startsWith('agent/a89a2006-72b4-470d-8282-3f1e4c88dc29/1790410048596/'))
  assert.ok(id.endsWith('/14'), id)

  // A missing or hostile conversation id must not produce a rejected request.
  for (const seed of [null, '', '../../etc/passwd', 'x'.repeat(200)]) {
    const out = buildCodeAssistRequestId(seed, 0, 1790410048596)
    assert.match(out, /^agent\/[A-Za-z0-9-]{1,64}\/[0-9]{13}\/[A-Za-z0-9-]{1,64}\/0$/, `${seed}: ${out}`)
  }
  // Step is coerced, never trusted.
  assert.ok(buildCodeAssistRequestId('c', -3, 1790410048596).endsWith('/0'))
  assert.ok(buildCodeAssistRequestId('c', 'nope', 1790410048596).endsWith('/0'))
})

test('step counts conversation turns, not messages', () => {
  // The official `step` segment advances once per turn. A turn is a user entry
  // plus the model reply, so the same turn must yield the same step whether or
  // not the reply is already in the array.
  assert.equal(codeAssistStepOf({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), 1)
  assert.equal(
    codeAssistStepOf({
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ text: 'yo' }] },
      ],
    }),
    1,
  )
  assert.equal(
    codeAssistStepOf({
      contents: [
        { role: 'user', parts: [{ text: 'a' }] },
        { role: 'model', parts: [{ text: 'b' }] },
        { role: 'user', parts: [{ text: 'c' }] },
      ],
    }),
    2,
  )
  // Multi-part model replies do not inflate the count.
  assert.equal(
    codeAssistStepOf({
      contents: [
        { role: 'user', parts: [{ text: 'a' }] },
        { role: 'model', parts: [{ text: 'b' }, { text: 'c' }, { text: 'd' }] },
      ],
    }),
    1,
  )
  // Degenerate bodies must not throw or produce a negative step.
  assert.equal(codeAssistStepOf({ contents: [] }), 0)
  assert.equal(codeAssistStepOf({}), 0)
  assert.equal(codeAssistStepOf(null), 0)
  assert.equal(codeAssistStepOf({ contents: 'nope' }), 0)
  assert.equal(codeAssistStepOf({ contents: [null, 1, { role: 'model' }] }), 0)
})

test('envelope carries the five official fields and nests the gemini body', () => {
  const envelope = wrapCodeAssistRequest({
    body: BODY,
    project: 'aicode-consumers',
    model: 'gemini-3-pro',
    requestId: REQ_ID,
  })
  assert.deepEqual(envelope, {
    project: 'aicode-consumers',
    requestId: REQ_ID,
    request: BODY,
    model: 'gemini-3-pro',
    userAgent: ANTIGRAVITY_USER_AGENT,
  })
  // No tools, so this is not an agent turn.
  assert.equal('requestType' in envelope, false)
})

test('envelope marks tool turns as agent requests', () => {
  const tools = { ...BODY, tools: [{ functionDeclarations: [{ name: 'f' }] }] }
  const envelope = wrapCodeAssistRequest({
    body: tools,
    project: 'p',
    model: 'm',
    requestId: REQ_ID,
  })
  assert.equal(envelope.requestType, 'agent')

  const toolConfig = { ...BODY, toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
  assert.equal(
    wrapCodeAssistRequest({ body: toolConfig, project: 'p', model: 'm', requestId: REQ_ID }).requestType,
    'agent',
  )
})

test('an already-wrapped body is not wrapped twice', () => {
  const once = wrapCodeAssistRequest({ body: BODY, project: 'p', model: 'm', requestId: REQ_ID })
  const twice = wrapCodeAssistRequest({ body: once, project: 'p', model: 'm', requestId: REQ_ID })
  assert.equal(twice.request, BODY, 'inner request must stay the plain gemini body')
})

test('envelope rejects unusable inputs', () => {
  const bad = [
    { body: null, project: 'p', model: 'm', requestId: REQ_ID },
    { body: [], project: 'p', model: 'm', requestId: REQ_ID },
    { body: BODY, project: '', model: 'm', requestId: REQ_ID },
    { body: BODY, project: 'p'.repeat(129), model: 'm', requestId: REQ_ID },
    { body: BODY, project: 'p', model: '', requestId: REQ_ID },
    { body: BODY, project: 'p', model: 'm', requestId: 'nope' },
    { body: BODY, project: 'p', model: 'm', requestId: 'agent/x/123/b/1' },
  ]
  for (const args of bad) assert.equal(wrapCodeAssistRequest(args), null, JSON.stringify(args).slice(0, 80))
})

function jsonResponse(status, body, contentType = 'application/json') {
  return {
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => body,
    json: async () => JSON.parse(body),
  }
}

function sseResponse(status = 200) {
  const chunk = new TextEncoder().encode(
    'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}}\n\n',
  )
  return {
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(chunk)
        controller.close()
      },
    }),
    text: async () => '',
  }
}

test('stream sends bearer auth and the antigravity envelope', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return sseResponse()
  }
  const out = await openCodeAssistStream({
    accessToken: 'ya29.fixture',
    project: 'aicode-consumers',
    model: 'gemini-3-pro',
    body: BODY,
    requestId: REQ_ID,
    fetchImpl,
  })
  assert.equal(out.ok, true)
  assert.equal(out.status, 200)
  assert.ok(out.stream, 'body stream must be handed back for relaying')
  assert.equal(seen.length, 1)
  assert.match(
    seen[0].url,
    /^https:\/\/daily-cloudcode-pa\.googleapis\.com\/v1internal:streamGenerateContent\?alt=sse$/,
  )
  const headers = seen[0].init.headers
  assert.equal(headers.Authorization, 'Bearer ya29.fixture')
  assert.equal(headers['User-Agent'], ANTIGRAVITY_USER_AGENT)
  assert.ok(headers['X-Goog-Api-Client'], 'nodejs-client marker expected')
  // Consumer accounts answer 403 if this accompanies a content request.
  assert.equal('x-goog-user-project' in headers, false)
  assert.equal('X-Goog-User-Project' in headers, false)
  const sent = JSON.parse(seen[0].init.body)
  assert.equal(sent.project, 'aicode-consumers')
  assert.deepEqual(sent.request, BODY)
})

test('stream falls back to the production host on a daily-host failure', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    if (url.includes('daily-')) return jsonResponse(503, '{}')
    return sseResponse()
  }
  const out = await openCodeAssistStream({
    accessToken: 'ya29.fixture',
    project: 'p',
    model: 'm',
    body: BODY,
    requestId: REQ_ID,
    fetchImpl,
  })
  assert.equal(out.ok, true)
  assert.equal(urls.length, 2)
  assert.match(urls[0], /daily-/)
  assert.match(urls[1], /^https:\/\/cloudcode-pa\.googleapis\.com/)
})

test('stream does not retry a fatal upstream answer', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return jsonResponse(403, JSON.stringify({ error: { message: 'PERMISSION_DENIED' } }))
  }
  const out = await openCodeAssistStream({
    accessToken: 'ya29.fixture',
    project: 'p',
    model: 'm',
    body: BODY,
    requestId: REQ_ID,
    fetchImpl,
  })
  assert.equal(out.ok, false)
  assert.equal(out.status, 403)
  assert.equal(urls.length, 1, 'a 403 is terminal, not a host failover')
  assert.match(out.errorBody, /PERMISSION_DENIED/)
})

test('stream surfaces a 200 that is not SSE instead of relaying it', async () => {
  const fetchImpl = async () => jsonResponse(200, '{"models":[]}')
  const out = await openCodeAssistStream({
    accessToken: 'ya29.fixture',
    project: 'p',
    model: 'm',
    body: BODY,
    requestId: REQ_ID,
    fetchImpl,
  })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'gemini_inference_invalid_output')
})

test('stream refuses a missing credential or an unusable envelope', async () => {
  let called = false
  const fetchImpl = async () => {
    called = true
    return sseResponse()
  }
  assert.equal(
    (
      await openCodeAssistStream({
        accessToken: '',
        project: 'p',
        model: 'm',
        body: BODY,
        requestId: REQ_ID,
        fetchImpl,
      })
    ).code,
    'gemini_oauth_required',
  )
  assert.equal(
    (
      await openCodeAssistStream({
        accessToken: 'x',
        project: '',
        model: 'm',
        body: BODY,
        requestId: REQ_ID,
        fetchImpl,
      })
    ).code,
    'gemini_invalid_request',
  )
  assert.equal(
    (
      await openCodeAssistStream({
        accessToken: 'x',
        project: 'p',
        model: 'm',
        body: BODY,
        requestId: 'bad',
        fetchImpl,
      })
    ).code,
    'gemini_invalid_request',
  )
  assert.equal(called, false, 'validation must happen before any network call')
})

test('model discovery normalises the models/ prefix and filters junk', async () => {
  const fetchImpl = async () =>
    jsonResponse(
      200,
      JSON.stringify({
        models: [
          { name: 'models/gemini-3-pro' },
          { name: 'gemini-3-flash' },
          'models/gemini-2.5-flash',
          { name: 'models/Bad Name!' },
          { name: '' },
          null,
        ],
      }),
    )
  const out = await fetchCodeAssistModels({ accessToken: 'ya29.fixture', projectId: 'p', fetchImpl })
  assert.equal(out.ok, true)
  assert.deepEqual(out.models, ['gemini-3-pro', 'gemini-3-flash', 'gemini-2.5-flash'])
})

test('model discovery returns a failure instead of throwing', async () => {
  const out = await fetchCodeAssistModels({
    accessToken: 'ya29.fixture',
    fetchImpl: async () => jsonResponse(401, '{}'),
  })
  assert.equal(out.ok, false)
  assert.equal(out.status, 401)

  assert.equal(
    (await fetchCodeAssistModels({ accessToken: '', fetchImpl: async () => ({}) })).code,
    'gemini_oauth_required',
  )
})
