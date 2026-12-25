import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'

export const uuid = () => crypto.randomUUID()

export async function tempDir(prefix = 'boost-test-') {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

export class FakeCtx {
  constructor(services) {
    this.services = services
    this.handlers = []
    this.effects = []
    this.logger = { info() {}, warn() {}, error() {} }
  }
  get(name) { return this.services.get(name) }
  on(event, handler, options) {
    const entry = { event, handler, options }
    this.handlers.push(entry)
    return () => { const i = this.handlers.indexOf(entry); if (i >= 0) this.handlers.splice(i, 1) }
  }
  effect(fn) { const d = fn(); this.effects.push(d); return d }
  handlersFor(event) { return this.handlers.filter(h => h.event === event) }
}

export class FakeDsh {
  constructor() {
    this.services = new Map()
    this.sessions = new Map()
    this.raw = new Map()
    this.messages = new Map()
    this.ctx = new FakeCtx(this.services)
    this.counter = 0
    const controller = {
      list: async () => ({
        items: [...this.sessions.values()].map(s => ({
          sessionId: s.sessionId, updatedAt: s.updatedAt, running: s.running, blank: false,
          origin: s.origin, cwd: s.cwd,
          projections: { kind: 'sequenced', asOfSeq: 0, values: { title: s.title } },
        })),
      }),
      state: async ({ sessionId }) => {
        const s = this.sessions.get(sessionId)
        if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        return { cursor: (this.raw.get(sessionId)?.length ?? 1) - 1, active: s.active ?? true, running: s.running, queue: s.queue ?? null, pendingInput: s.pendingInput ?? [] }
      },
      create: async ({ cwd, workspaceId, agentPreset }) => {
        if (workspaceId !== undefined && cwd !== undefined) throw Object.assign(new Error('accepts workspaceId or cwd, not both'), { code: 'gateway/bad-request' })
        let ws = null
        if (workspaceId !== undefined) {
          ws = this.services.get('workspaceRegistry')?.get?.(workspaceId)
          if (!ws) throw Object.assign(new Error('workspace not found'), { code: 'workspace/not-found' })
        }
        const sessionId = `s_${++this.counter}`
        this.sessions.set(sessionId, { sessionId, title: '新会话', updatedAt: Date.now(), running: false, cwd: ws?.path ?? cwd, agentPreset: agentPreset ?? 'default' })
        this.raw.set(sessionId, [])
        if (ws) { if (!Array.isArray(ws.sessionIds)) ws.sessionIds = []; ws.sessionIds.push(sessionId) }
        return { sessionId, ...(agentPreset ? { agentPreset } : {}) }
      },
      prompt: async request => {
        const s = this.sessions.get(request.sessionId)
        if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        const key = `${request.sessionId}:${request.requestId}`
        if (this.messages.has(key)) return { accepted: true }
        this.messages.set(key, request)
        const text = request.content.find(p => p.type === 'text')?.text ?? ''
        this.appendRaw(request.sessionId, 'user/message', {
          id: `m_u_${this.messages.size}`, role: 'user', content: [{ type: 'text', text }],
          source: { kind: 'user', rpcId: request.requestId },
        })
        return { accepted: true }
      },
      cancel: async ({ sessionId }) => {
        if (!this.sessions.has(sessionId)) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        return { accepted: true }
      },
      updateQueue: async ({ sessionId, itemId, action }) => {
        const s = this.sessions.get(sessionId)
        if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        const idx = (s.queue ?? []).findIndex(q => q.id === itemId)
        if (idx < 0) throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' })
        if (action.kind === 'remove') s.queue.splice(idx, 1)
        else if (action.kind === 'steer') s.queue[idx].placement = 'steering'
        return { accepted: true }
      },
      projections: async ({ sessionId }) => {
        const s = this.sessions.get(sessionId)
        if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        return { kind: 'sequenced', values: { title: s.title, modelSelection: { lastUsed: null, next: s.modelSelection ?? null } } }
      },
      selectModel: async request => {
        const s = this.sessions.get(request.sessionId)
        if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        const llm = this.services.get('llm')
        const models = await llm.listModels(request.provider)
        if (!models.some(m => m.id === request.model)) throw Object.assign(new Error('unavailable'), { code: 'session/model-unavailable' })
        const selected = { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) }
        s.modelSelection = selected
        return { selected }
      },
    }
    this.services.set('sessionController', controller)
    this.services.set('sessionQuery', {
      readSession: async sessionId => {
        if (!this.raw.has(sessionId)) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { session: { id: sessionId }, inheritedEventCount: 0, events: structuredClone(this.raw.get(sessionId)) }
      },
    })
    const registry = {
      archivedSessionIds: [],
      workspaces: [],
      list() { return this.workspaces },
      get(id) { return this.workspaces.find(w => w.id === id) },
      async attachSession(id, sessionId) { const w = this.get(id); if (w) { if (!Array.isArray(w.sessionIds)) w.sessionIds = []; if (!w.sessionIds.includes(sessionId)) w.sessionIds.push(sessionId) } },
      async archiveSession(sessionId) { if (!this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId) },
    }
    this.services.set('workspaceRegistry', registry)
    this.services.set('agentPresets', { list: async () => [{ id: 'default' }, { id: 'research' }] })
    this.services.set('llm', {
      listProviders: async () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'local', name: 'Local' }],
      listModels: async provider => provider === 'deepseek'
        ? [{ provider, id: 'deepseek-chat', name: 'DeepSeek Chat' }, { provider, id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }]
        : provider === 'local' ? [{ provider, id: 'local-small', name: 'Local Small' }] : [],
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: model,
        reasoning: model === 'deepseek-reasoner'
          ? { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' }
          : { efforts: [] },
      }),
    })
    this.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
  }

  addSession(sessionId, { title = 'Test session', cwd = process.cwd(), updatedAt = Date.now(), origin, running = false } = {}) {
    this.sessions.set(sessionId, { sessionId, title, cwd, updatedAt, origin, running })
    this.raw.set(sessionId, [])
    return sessionId
  }

  appendRaw(sessionId, type, data, { time = Date.now(), emit = true } = {}) {
    const events = this.raw.get(sessionId)
    if (!events) throw new Error('no such fake session')
    const ev = { type, seq: events.length, time, data }
    events.push(ev)
    const s = this.sessions.get(sessionId)
    if (s) s.updatedAt = time
    if (emit) {
      for (const { handler } of this.ctx.handlersFor('session/event')) handler({ id: sessionId }, ev)
    }
    return ev
  }
}

/** Tiny HTTP client using node:http so arbitrary Host/token headers are controlled. */
export function httpRequest(port, method, pathname, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname, headers: {
        ...(payload ? { 'Content-Length': payload.length } : {}), ...headers,
      },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        let json
        try { json = JSON.parse(raw.toString('utf8')) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

export async function control(runtime, method, pathname, body, extraHeaders = {}) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  return await httpRequest(runtime.control.port, method, pathname, {
    Host: `127.0.0.1:${runtime.control.port}`,
    'X-Boost-Control': runtime.controlToken,
    ...(payload ? { 'Content-Type': 'application/json' } : {}),
    ...extraHeaders,
  }, payload)
}

export function rpcHeaders(token, requestId = uuid(), extra = {}) {
  return {
    Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1', 'X-Request-Id': requestId,
    'Content-Type': 'application/json; charset=utf-8', ...extra,
  }
}

export async function rpc(runtime, token, method, params = {}, extra = {}) {
  return await httpRequest(runtime.lan.port, 'POST', `/remote/rpc/${method}`, rpcHeaders(token, extra.requestId ?? uuid(), extra.headers), { params })
}

export function pairHeaders(ticket, requestId = uuid()) {
  return rpcHeaders(ticket, requestId)
}

export async function pairDevice(runtime, { name = 'Pixel 9', deviceId = uuid() } = {}) {
  const created = await control(runtime, 'POST', '/control/pairings', {})
  if (created.status !== 200) throw new Error(`create pairing failed ${created.status} ${created.raw}`)
  const qr = JSON.parse(created.json.result.qrPayload)
  const req = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(qr.tok), {
    pairId: qr.id,
    device: { deviceId, name, platform: 'android', model: 'Pixel 9', appVersion: '0.1.0', protocolVersion: 1 },
  })
  if (req.status !== 200) throw new Error(`pair request failed ${req.status} ${req.raw}`)
  const conf = await control(runtime, 'POST', `/control/pairings/${qr.id}/confirm`, { deviceId, sas: req.json.result.sas })
  if (conf.status !== 200) throw new Error(`confirm failed ${conf.status} ${conf.raw}`)
  const st = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(qr.tok), { pairId: qr.id })
  const token = st.json?.result?.token
  await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(qr.tok), { pairId: qr.id, tokenId: st.json.result.tokenId })
  return { ticket: qr.tok, pairId: qr.id, deviceId, token, tokenId: st.json.result.tokenId, sas: req.json.result.sas }
}

export async function openSse(runtime, token, sessionId, lastEventId) {
  const headers = { Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1', Accept: 'text/event-stream', 'Accept-Encoding': 'identity' }
  if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId
  return await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: runtime.lan.port, method: 'GET', path: `/remote/events?sessionId=${encodeURIComponent(sessionId)}`, headers }, res => {
      const stream = { status: res.statusCode, headers: res.headers, res, req, chunks: [], ended: false, error: null, waiters: [] }
      res.on('data', c => { stream.chunks.push(c); for (const w of [...stream.waiters]) w() })
      res.on('end', () => { stream.ended = true; for (const w of [...stream.waiters]) w() })
      res.on('error', e => { stream.error = e; stream.ended = true; for (const w of [...stream.waiters]) w() })
      resolve(stream)
    })
    req.on('error', reject)
    req.end()
  })
}

export function sseText(stream) { return Buffer.concat(stream.chunks).toString('utf8') }

export function parseSse(text) {
  const frames = []
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue
    const frame = { event: 'message', data: null }
    const data = []
    let comment = false
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) { comment = true; continue }
      if (line.startsWith('event:')) frame.event = line.slice(6).trim()
      else if (line.startsWith('id:')) frame.id = line.slice(3).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    }
    if (comment && data.length === 0) { continue }
    if (data.length) { try { frame.data = JSON.parse(data.join('\n')) } catch { frame.data = data.join('\n') } }
    frames.push(frame)
  }
  return frames
}

export async function waitFor(predicate, { timeoutMs = 3000, interval = 15 } = {}) {
  const start = Date.now()
  for (;;) {
    const v = await predicate()
    if (v) return v
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(r => setTimeout(r, interval))
  }
}

export async function closeRuntime(runtime) {
  await runtime.stop()
  // let fire-and-forget store writes settle
  await new Promise(r => setTimeout(r, 30))
}
