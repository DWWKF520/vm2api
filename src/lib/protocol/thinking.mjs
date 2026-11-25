import { REASONING_EFFORTS, firstNonEmptyEffort, isEmptyEffortValue, reasoningEffortOf } from './log-fields.mjs'

import {
  normalizeThinkingByPolicy,
  getCapabilities,
  getModelParams,
  canRepairAdaptiveThinking,
  clampEnabledThinkingBudget,
  resolvePlatformThinkingBudget,
  MIN_THINKING_BUDGET,
} from './model-policy.mjs'
import {
  anthropicContentIsEmpty,
  mergeConsecutiveAnthropicMessages,
  messageHasTurnControls,
  stripEmptyEffort,
} from './sanitize.mjs'

export { canRepairAdaptiveThinking, clampEnabledThinkingBudget, resolvePlatformThinkingBudget, MIN_THINKING_BUDGET }

/** Kept for routing validation; display is caller-owned on the wire either way. */
export const THINKING_DISPLAY_MODES = ['summarized', 'passthrough']

export function thinkingDisplayMode(routing) {
  const raw = String(routing?.compatibility?.thinking_display ?? '')
    .trim()
    .toLowerCase()
  return raw === 'passthrough' ? 'passthrough' : 'summarized'
}

/**
 * OpenAI reasoning <-> Claude thinking mapping.
 * Caller thinking is forwarded as sent; only an omitted field falls back to a
 * model default, and the upstream owns whether the combination is accepted.
 */

const EFFORT_TO_BUDGET = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 32768,
}

export function openaiReasoningToClaudeThinking(body) {
  const effort = firstNonEmptyEffort(
    body?.reasoning_effort,
    body?.reasoning && typeof body.reasoning === 'object' ? body.reasoning.effort : undefined,
  )
  if (effort === undefined) return null

  const e = String(effort).trim().toLowerCase()
  if (e === 'none' || e === 'off') {
    return { type: 'disabled' }
  }

  const budget = EFFORT_TO_BUDGET[e]
  if (budget) {
    return { type: 'enabled', budget_tokens: budget }
  }
  return { type: 'enabled', budget_tokens: EFFORT_TO_BUDGET.medium }
}

export function claudeThinkingToOpenAIReasoning(claude) {
  const texts = []
  for (const b of claude.content || []) {
    if (b.type === 'thinking' && b.thinking) texts.push(b.thinking)
    if (b.type === 'redacted_thinking') texts.push('[redacted_thinking]')
  }
  if (!texts.length) return null
  return texts.join('\n')
}

/** Models that accept thinking.type = "adaptive" */
export function modelSupportsAdaptiveThinking(model = '') {
  const m = String(model || '')
    .toLowerCase()
    .split('[')[0]
  if (!m) return false
  if (/haiku-5/.test(m)) return true
  if (m.includes('haiku')) return false
  if (/claude-3[.-]/.test(m)) return false
  // 4.5 family
  if (/claude-(sonnet|opus)-4-5/.test(m)) return false
  if (/claude-(sonnet|opus)-4-202/.test(m)) return false
  // bare claude-sonnet-4 / claude-opus-4 (pre-4.6)
  if (/claude-(sonnet|opus)-4$/.test(m)) return false
  // 4.6+
  if (/claude-(sonnet|opus)-4-[6-9]/.test(m)) return true
  if (/claude-(sonnet|opus)-4\.[6-9]/.test(m)) return true
  // 4.7 / 4.8 opus
  if (/claude-opus-4-[7-9]/.test(m)) return true
  // 5-series + fable/mythos
  if (/claude-(opus|sonnet|fable|mythos)-5/.test(m)) return true
  if (m.includes('fable') || m.includes('mythos')) return true
  return false
}

/** Caller thinking is the wire contract; only a body that omitted it gets a model default. */
export function normalizeThinkingForModel(body = {}) {
  try {
    return normalizeThinkingByPolicy(body)
  } catch (error) {
    if (error?.code === 'thinking_incompatible') throw error
    /* fall through */
  }
  return body
}

/** Display is caller-owned: the outbound body keeps whatever the caller sent. */
export function downgradeUngatedThinkingDisplay(body = {}) {
  return body
}

export function applyThinkingDisplay(body) {
  return body
}

/** A missing thinking field is filled from the model default, never a caller value. */
export function ensureUnofficialAdaptiveThinking(body = {}) {
  return body
}
export function ensureOfficialPrintThinking(body = {}) {
  return body
}

export function modelSupportsEffort(model = '') {
  try {
    return getCapabilities(model)?.supports_effort === true
  } catch {
    const m = String(model || '').toLowerCase()
    if (!m) return false
    if (m.includes('haiku')) return false
    if (/claude-(sonnet|opus)-4-5/.test(m)) return false
    return true
  }
}

/** Haiku / 4.5 reject output_config.effort even with the effort beta. */
export function stripUnsupportedEffort(body = {}) {
  if (!body || typeof body !== 'object') return body
  if (modelSupportsEffort(body.model)) return body
  let out = body
  if (
    body.output_config &&
    typeof body.output_config === 'object' &&
    Object.prototype.hasOwnProperty.call(body.output_config, 'effort')
  ) {
    const next = { ...body.output_config }
    delete next.effort
    if (Object.keys(next).length === 0) {
      out = { ...body }
      delete out.output_config
    } else {
      out = { ...body, output_config: next }
    }
  }
  if (!Array.isArray(out.messages)) return out
  let messagesChanged = false
  const messages = []
  for (const message of out.messages) {
    if (
      !message?.output_config ||
      typeof message.output_config !== 'object' ||
      !Object.prototype.hasOwnProperty.call(message.output_config, 'effort')
    ) {
      messages.push(message)
      continue
    }
    messagesChanged = true
    const nextConfig = { ...message.output_config }
    delete nextConfig.effort
    const nextMessage = { ...message }
    if (Object.keys(nextConfig).length === 0) delete nextMessage.output_config
    else nextMessage.output_config = nextConfig
    if (anthropicContentIsEmpty(nextMessage.content) && !messageHasTurnControls(nextMessage)) continue
    messages.push(nextMessage)
  }
  if (!messagesChanged) return out
  return { ...out, messages: mergeConsecutiveAnthropicMessages(messages) }
}

/** Resolve model default effort: panel default_effort, else catalog default, else high. */
export function resolveModelDefaultEffort(model) {
  let configured
  try {
    configured = getModelParams(model)?.default_effort
  } catch {
    configured = undefined
  }
  if (configured === 'off') return 'off'
  const normalized = typeof configured === 'string' ? configured.trim().toLowerCase() : ''
  if (normalized) return normalized
  return catalogEffort(model) || 'high'
}

/** Official fill: missing or empty output_config.effort. `default_effort: off` adds nothing. */
export function ensureUnofficialEffortHigh(body = {}) {
  if (!body || typeof body !== 'object') return body
  if (!modelSupportsEffort(body.model)) return stripUnsupportedEffort(body)
  const cleaned = stripEmptyEffort(body)
  const effort = resolveModelDefaultEffort(cleaned.model)
  if (effort === 'off') return cleaned
  if (cleaned.output_config && typeof cleaned.output_config === 'object') {
    if (!isEmptyEffortValue(cleaned.output_config.effort)) return cleaned
    return { ...cleaned, output_config: { ...cleaned.output_config, effort } }
  }
  return { ...cleaned, output_config: { effort } }
}

// Same order as cli-node getDefaultEffortForModel: longer ids first.
const CATALOG_EFFORT = [
  ['haiku-5', 'medium'],
  ['sonnet-5-5', 'medium'],
  ['sonnet-5', 'high'],
  ['sonnet-4-6', 'high'],
  ['opus-5-5', 'medium'],
  ['opus-5', 'high'],
  ['opus-4-8', 'high'],
  ['opus-4-7', 'xhigh'],
  ['opus-4-6', 'xhigh'],
  ['fable-5-2', 'medium'],
  ['fable-5-1', 'high'],
  ['fable-5', 'high'],
  ['mythos-5-2', 'medium'],
  ['mythos-5-1', 'high'],
]

function catalogEffort(model) {
  const id = String(model || '').toLowerCase()
  const hit = CATALOG_EFFORT.find(([needle]) => id.includes(needle))
  return hit ? hit[1] : null
}

/**
 * Effort column. Caller or outbound field wins. Otherwise the level cli-node
 * attaches: panel default_effort, else the catalog default. `off` stays null.
 * Models that reject effort stay null.
 */
export function loggedReasoningEffort(body) {
  const explicit = reasoningEffortOf(body)
  if (explicit) return explicit
  if (!body || typeof body !== 'object' || !modelSupportsEffort(body.model)) return null
  const effort = resolveModelDefaultEffort(body.model)
  if (effort === 'off') return null
  return REASONING_EFFORTS.has(effort) ? effort : null
}
