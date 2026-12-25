/**
 * Pure DSH-session-event -> Boost durable-event normalizer.
 * Only the seven exposed types occupy protocol seq; everything else is filtered.
 * Truncation is deterministic and is shared by live, replay and history paths.
 */
const MESSAGE_MAX = 262144
const ARG_MAX = 65536
const RESULT_MAX = 32768

export function truncateUtf8(text, max) {
  const s = typeof text === 'string' ? text : ''
  if (Buffer.byteLength(s, 'utf8') <= max) return { text: s, truncated: false }
  let bytes = 0, out = ''
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (bytes + n > max) break
    out += ch
    bytes += n
  }
  return { text: out, truncated: true }
}

function mapUserContent(content) {
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      const t = truncateUtf8(block.text, MESSAGE_MAX)
      parts.push(t.truncated ? { type: 'text', text: t.text, truncated: true } : { type: 'text', text: t.text })
    } else if (block.type === 'image' && block.attachment) {
      const a = block.attachment
      parts.push({
        type: 'attachment', kind: 'image',
        name: typeof a.name === 'string' && a.name ? a.name : 'image',
        ...(typeof a.mediaType === 'string' ? { mediaType: a.mediaType } : {}),
        ...(Number.isFinite(a.bytes) ? { bytes: a.bytes } : {}),
      })
    } else if (block.type === 'file' && block.attachment) {
      const a = block.attachment
      parts.push({
        type: 'attachment', kind: 'file',
        name: typeof a.name === 'string' && a.name ? a.name : 'file',
        ...(Number.isFinite(a.bytes) ? { bytes: a.bytes } : {}),
      })
    }
  }
  return parts.length ? parts : [{ type: 'text', text: '' }]
}

function mapAssistantContent(content) {
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text' && block.type !== 'reasoning') continue
    if (typeof block.text !== 'string') continue
    const t = truncateUtf8(block.text, MESSAGE_MAX)
    parts.push(t.truncated ? { type: block.type, text: t.text, truncated: true } : { type: block.type, text: t.text })
  }
  return parts
}

function mapToolResultContent(content) {
  const pieces = []
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') pieces.push(block.text)
    else if (block.type === 'image') pieces.push('[image result]')
    else if (block.type === 'file') pieces.push('[file result]')
    else pieces.push(`[${String(block.type || 'unknown')} result]`)
  }
  const t = truncateUtf8(pieces.join('\n'), RESULT_MAX)
  return { content: [{ type: 'text', text: t.text }], truncated: t.truncated }
}

function mapUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const keys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
  const out = {}
  for (const key of keys) {
    const v = raw[key]
    if (Number.isSafeInteger(v) && v >= 0) out[key] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** @returns a protocol durable event without seq/sessionId (assigned by caller), or null when filtered. */
export function normalizeDurableEvent(raw, sessionId, seq) {
  if (!raw || typeof raw !== 'object') return null
  const data = raw.data && typeof raw.data === 'object' ? raw.data : {}
  const type = raw.type
  let out
  switch (type) {
    case 'turn/start':
      out = { type: 'turn.started', data: { turn: Number(data.turn ?? 0) } }
      break
    case 'turn/end': {
      const reasonObj = data.reason && typeof data.reason === 'object' ? data.reason : {}
      const d = { turn: Number(data.turn ?? 0), reason: String(reasonObj.kind ?? 'completed') }
      if (reasonObj.kind === 'aborted' && reasonObj.reason && typeof reasonObj.reason.kind === 'string') {
        d.abortCause = reasonObj.reason.kind
      }
      if (reasonObj.kind === 'error' && reasonObj.error && typeof reasonObj.error === 'object') {
        const e = reasonObj.error
        d.error = { message: String(e.message ?? ''), ...(typeof e.code === 'string' ? { code: e.code } : {}) }
      }
      out = { type: 'turn.ended', data: d }
      break
    }
    case 'user/message': {
      // DSH stores system-injected context as user-role messages too
      // (runtime-context, skill-catalog, time-context, agent-message,
      // subagent-settled, ptc-mode, retry ...). Only real human prompts may
      // cross to the phone as `message.user`; never expose the prompt/agent
      // machinery as if the user typed it.
      if (!data.source || typeof data.source !== 'object' || data.source.kind !== 'user') return null
      const d = { messageId: String(data.id ?? ''), content: mapUserContent(data.content) }
      if (data.source && data.source.kind === 'user' && typeof data.source.rpcId === 'string' && data.source.rpcId) {
        d.clientMessageId = data.source.rpcId
      }
      out = { type: 'message.user', data: d }
      break
    }
    case 'assistant/message': {
      const message = data.message && typeof data.message === 'object' ? data.message : data
      const d = {
        messageId: String(message.id ?? ''), turn: Number(data.turn ?? 0), step: Number(data.step ?? 0),
        content: mapAssistantContent(message.content),
      }
      if (data.interrupted === true) d.interrupted = true
      const usage = mapUsage(data.usage)
      if (usage) d.usage = usage
      out = { type: 'assistant.message', data: d }
      break
    }
    case 'assistant/attempt':
      out = { type: 'assistant.attempt_abandoned', data: { turn: Number(data.turn ?? 0), step: Number(data.step ?? 0) } }
      break
    case 'tool/call': {
      const t = truncateUtf8(typeof data.arguments === 'string' ? data.arguments : '', ARG_MAX)
      const d = {
        callId: String(data.callId ?? ''), name: String(data.name ?? ''), arguments: t.text,
        turn: Number(data.turn ?? 0), step: Number(data.step ?? 0),
      }
      if (t.truncated) d.argumentsTruncated = true
      out = { type: 'tool.call', data: d }
      break
    }
    case 'tool/result': {
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const mapped = mapToolResultContent(message.content)
      const d = {
        callId: String(message.toolCallId ?? message.callId ?? ''), turn: Number(data.turn ?? 0), step: Number(data.step ?? 0),
        isError: message.isError === true, content: mapped.content,
      }
      if (mapped.truncated) d.truncated = true
      if (data.error && typeof data.error === 'object') {
        const err = {}
        for (const key of ['name', 'code', 'reason']) if (typeof data.error[key] === 'string') err[key] = data.error[key]
        if (Object.keys(err).length) d.error = err
      }
      out = { type: 'tool.result', data: d }
      break
    }
    default:
      return null
  }
  return {
    seq, sessionId, type: out.type,
    ts: Number.isFinite(raw.time) ? Math.trunc(raw.time) : Date.now(),
    data: out.data,
  }
}
