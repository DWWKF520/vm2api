/**
 * Gemini Code Assist over an Antigravity OAuth account -- Node side.
 *
 * Claude and Codex both reach their upstream from this process through
 * `makeProxyFetch`, so one proxy implementation (`createProxyAgent`) covers the
 * whole control plane. Gemini inference normally runs in the host service
 * because it drives the `agy` TUI inside a bwrap sandbox. Without an installed
 * payload there is no agy to drive, and Code Assist is then just an HTTPS
 * endpoint: keeping it here means the same agent, the same error mapping and the
 * same request log as every other provider.
 *
 * The host still owns the credential (it lives in a root-only profile), so the
 * access token is fetched over the control socket per turn and never persisted
 * on this side.
 */
import { makeProxyFetch } from '../protocol/codex-models.mjs'

export const CODE_ASSIST_DAILY = 'https://daily-cloudcode-pa.googleapis.com/v1internal:'
export const CODE_ASSIST = 'https://cloudcode-pa.googleapis.com/v1internal:'
export const ANTIGRAVITY_VERSION = '2.35.2'
export const ANTIGRAVITY_USER_AGENT = `antigravity/hub/${ANTIGRAVITY_VERSION} linux/amd64`
export const ANTIGRAVITY_API_CLIENT = 'gl-node/22.21.1'

const REQUEST_ID_RE = /^agent\/[A-Za-z0-9-]{1,64}\/[0-9]{13}\/[A-Za-z0-9-]{1,64}\/[0-9]{1,10}$/

/** Official Antigravity request id: `agent/{conversation}/{unixMs}/{trajectory}/{step}`. */
export function buildCodeAssistRequestId(conversationId, step, now = Date.now()) {
  const conversation = String(conversationId || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 64)
  return `agent/${conversation || 'conversation'}/${Math.trunc(now)}/${randomTrajectory()}/${Math.max(0, Math.trunc(step) || 0)}`
}

/**
 * Turn index for a Gemini `contents` array.
 *
 * The official client's `step` segment counts conversation turns, not messages:
 * one turn is a user entry plus the model reply. Counting user entries keeps the
 * value stable across a turn regardless of how many model parts it produced.
 */
export function codeAssistStepOf(body) {
  const contents = Array.isArray(body?.contents) ? body.contents : null
  if (!contents) return 0
  let turns = 0
  for (const entry of contents) {
    if (entry && typeof entry === 'object' && entry.role === 'user') turns += 1
  }
  return turns
}

function randomTrajectory() {
  // 8 hex chars, same length as the official client's trajectory segment.
  let out = ''
  for (let i = 0; i < 8; i += 1) out += '0123456789abcdef'[Math.floor(Math.random() * 16)]
  return out
}

/**
 * Fields the agy-native path adds that Code Assist rejects outright.
 *
 * `conversation_id` and `system_prompt_mode` are agy's own hints to the
 * craggemini kernel, not Gemini API fields: the upstream answers
 * `Unknown name "conversation_id" at 'request': Cannot find field.`
 * Session continuity on this path comes from `requestId` instead.
 */
const CODE_ASSIST_REJECTED_FIELDS = ['conversation_id', 'conversationId', 'system_prompt_mode']

function stripCodeAssistRejected(body) {
  let out = body
  for (const key of CODE_ASSIST_REJECTED_FIELDS) {
    if (!Object.hasOwn(out, key)) continue
    if (out === body) out = { ...body }
    delete out[key]
  }
  return out
}

/**
 * Find the first history `functionCall` that lost its `thoughtSignature`.
 *
 * Code Assist requires every `functionCall` part replayed from history to carry
 * the signature the model returned with it. A caller that rebuilds its own
 * history (or hand-writes one) usually keeps the call and drops the signature,
 * and upstream then answers HTTP 400 `Function call is missing a
 * thought_signature in functionCall parts`, which reads as a thinking
 * misconfiguration instead of a tool-history bug. Detecting it here names the
 * offending function and its position.
 *
 * Returns `{ name, position }` for the first offender, or `null` when every
 * replayed call is signed. A body with no replayed `functionCall` parts is fine.
 */
export function findUnsignedFunctionCall(body) {
  const contents = Array.isArray(body?.contents) ? body.contents : null
  if (!contents) return null
  let position = 0
  for (const turn of contents) {
    const parts = Array.isArray(turn?.parts) ? turn.parts : null
    if (!parts) continue
    for (const part of parts) {
      if (!part || typeof part !== 'object' || !part.functionCall) continue
      position += 1
      const sig = part.thoughtSignature
      if (typeof sig === 'string' && sig.length > 0) continue
      const name = typeof part.functionCall.name === 'string' ? part.functionCall.name : ''
      return { name, position }
    }
  }
  return null
}

/**
 * Wrap a plain Gemini body in the five-field Code Assist envelope.
 *
 * A caller that already sent an envelope passes through untouched, so the same
 * function is safe on both the native and converted paths.
 */
export function wrapCodeAssistRequest({ body, project, model, requestId, userAgent = ANTIGRAVITY_USER_AGENT }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  if (!project || typeof project !== 'string' || project.length > 128) return null
  if (!model || typeof model !== 'string') return null
  if (!requestId || !REQUEST_ID_RE.test(requestId)) return null
  const rawInner =
    body.request && typeof body.request === 'object' && !Array.isArray(body.request) ? body.request : body
  const inner = stripCodeAssistRejected(rawInner)
  const envelope = { project, requestId, request: inner, model, userAgent }
  if (Array.isArray(inner.tools) || inner.toolConfig) envelope.requestType = 'agent'
  return envelope
}

function endpointOrder() {
  return [CODE_ASSIST_DAILY, CODE_ASSIST]
}

/** Statuses worth replaying against the other Code Assist host. */
function isHostFailure(status) {
  return status === 404 || status === 500 || status === 502 || status === 503 || status === 504
}

/**
 * Stream one turn from Code Assist.
 *
 * Returns `{ ok, status, contentType, stream, endpoint }` so the caller can hand
 * `stream` straight to the scheduler's SSE relay. On a non-200 the body is read
 * and returned as `errorBody` for the shared error mapper.
 */
export async function openCodeAssistStream({
  accessToken,
  project,
  model,
  body,
  requestId,
  proxyUrl = null,
  signal = null,
  timeoutMs = 300_000,
  fetchImpl = null,
}) {
  if (typeof accessToken !== 'string' || !accessToken) {
    return { ok: false, status: 0, code: 'gemini_oauth_required' }
  }
  const envelope = wrapCodeAssistRequest({ body, project, model, requestId })
  if (!envelope) return { ok: false, status: 400, code: 'gemini_invalid_request' }
  const payload = JSON.stringify(envelope)
  if (Buffer.byteLength(payload) > 4 * 1024 * 1024) {
    return { ok: false, status: 413, code: 'gemini_invalid_request' }
  }
  const fetchFn = fetchImpl || makeProxyFetch(proxyUrl, timeoutMs, { maxMs: timeoutMs })

  let lastStatus = 0
  let lastBody = null
  for (const base of endpointOrder()) {
    let res
    try {
      res = await fetchFn(`${base}streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': ANTIGRAVITY_USER_AGENT,
          'X-Goog-Api-Client': ANTIGRAVITY_API_CLIENT,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          // No x-goog-user-project: consumer accounts answer 403 when that header
          // accompanies a content request.
        },
        body: payload,
      })
    } catch (err) {
      if (err?.name === 'AbortError') return { ok: false, status: 0, code: 'gemini_inference_timeout' }
      lastStatus = 0
      lastBody = null
      continue
    }
    const contentType = String(res.headers?.get?.('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    if (res.status === 200 && contentType === 'text/event-stream' && res.body) {
      return { ok: true, status: 200, contentType, stream: res.body, endpoint: base }
    }
    lastStatus = res.status
    lastBody = await res.text().catch(() => '')
    if (res.status === 200) {
      // 200 with a JSON body means the upstream refused to stream; surface it
      // rather than silently relaying a non-SSE payload.
      return { ok: false, status: 502, code: 'gemini_inference_invalid_output', errorBody: lastBody }
    }
    if (!isHostFailure(res.status)) {
      return { ok: false, status: res.status, code: null, errorBody: lastBody }
    }
  }
  return { ok: false, status: lastStatus, code: null, errorBody: lastBody }
}

/**
 * Read the model list for an authorized account.
 *
 * Mirrors what the host's `oauth-models` call does, so an environment authorized
 * on a payload-less host still learns which models it may schedule.
 */
export async function fetchCodeAssistModels({
  accessToken,
  projectId = null,
  proxyUrl = null,
  signal = null,
  timeoutMs = 20_000,
  fetchImpl = null,
}) {
  if (typeof accessToken !== 'string' || !accessToken) {
    return { ok: false, code: 'gemini_oauth_required' }
  }
  const fetchFn = fetchImpl || makeProxyFetch(proxyUrl, timeoutMs, { maxMs: timeoutMs })
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': ANTIGRAVITY_USER_AGENT,
    'X-Goog-Api-Client': ANTIGRAVITY_API_CLIENT,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  const bodyObj = projectId ? { project: projectId } : {}
  for (const base of endpointOrder()) {
    let res
    try {
      res = await fetchFn(`${base}fetchAvailableModels`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
      })
    } catch {
      continue
    }
    if (res.status !== 200) {
      if (isHostFailure(res.status)) continue
      return { ok: false, status: res.status, code: null }
    }
    let data
    try {
      data = await res.json()
    } catch {
      return { ok: false, status: 502, code: 'gemini_inference_invalid_output' }
    }
    const models = []
    for (const entry of Array.isArray(data?.models) ? data.models : []) {
      const name = typeof entry?.name === 'string' ? entry.name : typeof entry === 'string' ? entry : ''
      const id = name.replace(/^models\//, '')
      if (id && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(id)) models.push(id)
    }
    return { ok: true, models, project: projectId }
  }
  return { ok: false, status: 0, code: 'gemini_host_unavailable' }
}
