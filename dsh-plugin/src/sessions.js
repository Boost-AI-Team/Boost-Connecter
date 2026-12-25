import path from 'node:path'
import crypto from 'node:crypto'
import { BoostError, fromHostError } from './errors.js'
import { normalizeDurableEvent } from './normalizer.js'
import { UUID_RE } from './auth.js'
import { KeyedMutex } from './store.js'
import { queueView } from './approvals.js'

const ACTIVE_TIMEOUT_MS = 30_000

function hostCode(error) { return typeof error?.code === 'string' ? error.code : '' }

function encodeListCursor(row) {
  return Buffer.from(JSON.stringify({ v: 1, u: row.updatedAt, s: row.sessionId })).toString('base64url')
}

function decodeListCursor(cursor) {
  if (cursor === null || cursor === undefined) return null
  if (typeof cursor !== 'string') throw new BoostError('request/validation_failed', 'cursor must be a string or null')
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (c.v === 1 && Number.isFinite(c.u) && typeof c.s === 'string') return c
  } catch {}
  throw new BoostError('request/validation_failed', 'invalid cursor')
}

function titleOf(row) {
  const candidates = [row.projections?.values?.title, row.title, row.projections?.values?.name]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 512)
  return '新会话'
}

/**
 * Session RPCs backed by the live DSH 0.3.0-rc.5 Host services. Cold reads use
 * sessionQuery.readSession / observeSession and never resume an Agent.
 */
export class Sessions {
  constructor({ services, workspaces, store, config, approvals, hub, now = Date.now, log = () => {} }) {
    this.services = services
    this.ws = workspaces
    this.store = store
    this.config = config
    this.approvals = approvals
    this.hub = hub
    this.now = now
    this.log = log
    this.attempts = new Map()
    this.createLock = new KeyedMutex()
    this.messageLock = new KeyedMutex()
    this.queueSignatures = new Map()
  }

  svc(name) {
    const s = this.services
    if (!s) return undefined
    if (typeof s.get === 'function') { try { return s.get(name) } catch { return undefined } }
    return s[name]
  }

  controller() {
    const c = this.svc('sessionController')
    if (!c) throw new BoostError('server/busy', 'session controller is unavailable')
    return c
  }

  async rawEvents(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw new BoostError('request/validation_failed', 'sessionId is required')
    const query = this.svc('sessionQuery')
    try {
      if (query && typeof query.readSession === 'function') {
        const snap = await query.readSession(sessionId)
        return Array.isArray(snap?.events) ? snap.events : []
      }
      if (query && typeof query.observeSession === 'function') {
        const obs = await query.observeSession(sessionId, { projectionMode: 'none' })
        try { return Array.from(obs.events ?? []) } finally {
          try {
            if (typeof obs[Symbol.dispose] === 'function') obs[Symbol.dispose]()
            else if (typeof obs.dispose === 'function') obs.dispose()
          } catch {}
        }
      }
    } catch (error) {
      if (hostCode(error) === 'SESSION_QUERY_SESSION_NOT_FOUND') throw new BoostError('session/not_found', 'session not found')
      throw fromHostError(error)
    }
    throw new BoostError('server/busy', 'session history service is unavailable')
  }

  async dshState(sessionId) {
    try {
      const state = await this.controller().state({ sessionId }, AbortSignal.timeout(ACTIVE_TIMEOUT_MS))
      if (!state) throw new BoostError('session/not_found', 'session not found')
      return state
    } catch (error) {
      if (error instanceof BoostError) throw error
      if (hostCode(error) === 'session/not-found') throw new BoostError('session/not_found', 'session not found')
      throw fromHostError(error)
    }
  }

  async runtimeView(sessionId, deviceId) {
    const state = await this.dshState(sessionId)
    return this.approvals.runtimeView(sessionId, deviceId, state)
  }

  async list(params = {}) {
    const limit = params.limit === undefined || params.limit === null ? 50 : params.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.config.maxSessionListLimit) {
      throw new BoostError('request/validation_failed', `limit must be an integer from 1 to ${this.config.maxSessionListLimit}`)
    }
    const anchor = decodeListCursor(params.cursor)
    let value
    try { value = await this.controller().list({}, AbortSignal.timeout(ACTIVE_TIMEOUT_MS)) } catch (error) { throw fromHostError(error) }
    const rows = Array.isArray(value?.items) ? value.items : []
    let archived = new Set()
    const sessionWorkspace = new Map()
    try {
      const reg = this.svc('workspaceRegistry')
      if (reg && Array.isArray(reg.archivedSessionIds)) archived = new Set(reg.archivedSessionIds.map(String))
      // DSH's durable project registry: workspace id/title plus member session
      // ids. It is the same grouping the desktop sidebar uses.
      if (reg && typeof reg.list === 'function') {
        for (const ws of reg.list() ?? []) {
          if (!ws) continue
          const workspaceId = typeof ws.id === 'string' ? ws.id : String(ws.id ?? '')
          const workspaceTitle = typeof ws.title === 'string' ? ws.title.trim() : ''
          let members = []
          try { members = Array.isArray(ws.sessionIds) ? ws.sessionIds : [] } catch { members = [] }
          for (const sid of members) {
            if (typeof sid === 'string' && sid) sessionWorkspace.set(sid, { workspaceId, workspaceTitle })
          }
        }
      }
    } catch {}
    const items = []
    for (const row of rows) {
      if (!row || typeof row.sessionId !== 'string' || row.sessionId === '') continue
      if (row.origin === 'subagent' || archived.has(row.sessionId)) continue
      let state
      try { state = await this.dshState(row.sessionId) } catch (e) {
        if (e instanceof BoostError && e.code === 'session/not_found') continue
        state = null
      }
      const title = titleOf(row)
      // Empty "新会话" shells (e.g. the phone's new-session button tapped
      // repeatedly) are not real conversations. Hide them from the mobile
      // list until they contain at least one durable user/assistant/tool event.
      if (title === '新会话') {
        try {
          const raw = await this.rawEvents(row.sessionId)
          if (!raw.some(r => normalizeDurableEvent(r, row.sessionId, 1) !== null)) continue
        } catch {}
      }
      const item = {
        sessionId: row.sessionId,
        title,
        running: row.running === true,
        waitingForInput: this.approvals.hasPending(row.sessionId)
          || (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0),
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      }
      if (typeof row.cwd === 'string' && row.cwd) {
        const label = path.basename(row.cwd)
        if (label) item.workspaceLabel = label
      }
      // v1.4: project grouping metadata. Never expose the local cwd here;
      // unknown-project keys are a short hash, labels are human titles only.
      const ws = sessionWorkspace.get(row.sessionId)
      const cwd = typeof row.cwd === 'string' ? row.cwd : ''
      if (ws) {
        item.projectId = ws.workspaceId || 'workspace'
        item.projectLabel = ws.workspaceTitle || (cwd ? path.basename(cwd) : '') || '未命名项目'
      } else if (cwd) {
        item.projectId = 'cwd_' + crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 12)
        item.projectLabel = path.basename(cwd) || '未分组'
      } else {
        item.projectId = 'unfiled'
        item.projectLabel = '未分组'
      }
      if (typeof row.agentPreset === 'string' && row.agentPreset) item.agentPreset = row.agentPreset
      items.push(item)
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    let start = 0
    if (anchor) {
      start = items.findIndex(i => i.updatedAt < anchor.u || (i.updatedAt === anchor.u && i.sessionId > anchor.s))
      if (start < 0) start = items.length
    }
    const page = items.slice(start, start + limit)
    const more = start + page.length < items.length
    return { items: page, nextCursor: more && page.length ? encodeListCursor(page.at(-1)) : null }
  }

  /** DSH projects/workspaces selectable when creating a mobile session. */
  async workspaceOptions() {
    const items = []
    try {
      const reg = this.svc('workspaceRegistry')
      if (reg && typeof reg.list === 'function') {
        for (const ws of reg.list() ?? []) {
          if (!ws || typeof ws.id !== 'string' || !ws.id) continue
          const label = (typeof ws.title === 'string' && ws.title.trim()) || path.basename(String(ws.path ?? '')) || '未命名项目'
          items.push({ workspaceId: ws.id, label })
        }
      }
    } catch {}
    if (items.length === 0) {
      try {
        for (const root of this.ws.list()) items.push({ rootId: root.rootId, label: root.label })
      } catch {}
    }
    return { items }
  }

  /** Archive old empty "新会话" shells so they disappear from desktop too. */
  async cleanupEmptySessions() {
    const reg = this.svc('workspaceRegistry')
    if (!reg || typeof reg.archiveSession !== 'function') return { archived: 0 }
    let rows = []
    try {
      const value = await this.controller().list({}, AbortSignal.timeout(ACTIVE_TIMEOUT_MS))
      rows = Array.isArray(value?.items) ? value.items : []
    } catch { return { archived: 0 } }
    let archived = 0
    for (const row of rows) {
      if (!row || typeof row.sessionId !== 'string' || !row.sessionId) continue
      if (row.origin === 'subagent' || row.running === true || titleOf(row) !== '新会话') continue
      try {
        const raw = await this.rawEvents(row.sessionId)
        if (raw.some(r => normalizeDurableEvent(r, row.sessionId, 1) !== null)) continue
        await reg.archiveSession(row.sessionId, { stopActivity: true })
        archived++
      } catch {}
    }
    return { archived }
  }

  async create(params = {}) {
    const key = typeof params?.clientRequestId === 'string' ? params.clientRequestId : 'invalid'
    return await this.createLock.run(key, async () => await this._create(params))
  }

  async _create(params = {}) {
    if (typeof params.clientRequestId !== 'string' || !UUID_RE.test(params.clientRequestId)) {
      throw new BoostError('request/validation_failed', 'clientRequestId must be a lowercase UUID')
    }
    if (params.rootId !== undefined && typeof params.rootId !== 'string') {
      throw new BoostError('request/validation_failed', 'rootId must be a string')
    }
    if (params.workspaceId !== undefined && typeof params.workspaceId !== 'string') {
      throw new BoostError('request/validation_failed', 'workspaceId must be a string')
    }
    if (params.workspaceId !== undefined && params.rootId !== undefined) {
      throw new BoostError('request/validation_failed', 'workspaceId and rootId are mutually exclusive')
    }
    if (params.agentPreset !== undefined && (typeof params.agentPreset !== 'string' || !params.agentPreset || params.agentPreset.length > 128)) {
      throw new BoostError('request/validation_failed', 'agentPreset must be a non-empty string')
    }
    let workspace = null
    if (params.workspaceId !== undefined) {
      const reg = this.svc('workspaceRegistry')
      try { workspace = reg && typeof reg.get === 'function' ? reg.get(params.workspaceId) : undefined } catch { workspace = undefined }
      if (!workspace) throw new BoostError('workspace/root_not_found', 'workspace not found')
    }
    const root = workspace ? null : (params.rootId !== undefined ? this.ws.get(params.rootId) : this.ws.roots[0])
    if (!workspace && !root) throw new BoostError('workspace/root_not_found', 'no workspace root is configured')
    if (params.agentPreset !== undefined) {
      const registry = this.svc('agentPresets')
      if (registry && typeof registry.list === 'function') {
        let presets = []
        try { presets = await registry.list() } catch { presets = [] }
        if (Array.isArray(presets) && presets.length > 0
          && !presets.some(p => p && p.id === params.agentPreset && !p.broken)) {
          throw new BoostError('session/preset_unknown', 'agent preset is not installed')
        }
      }
    }
    const hashInput = JSON.stringify({
      workspaceId: params.workspaceId ?? null, rootId: root?.rootId ?? null,
      agentPreset: params.agentPreset ?? null,
    })
    const { sha256Hex } = await import('./auth.js')
    const hash = sha256Hex(hashInput)
    const prior = this.store.data.creates[params.clientRequestId]
    if (prior) {
      if (prior.hash !== hash) throw new BoostError('request/idempotency_conflict', 'clientRequestId reused with different parameters')
      return { ...prior.result }
    }
    let created
    try {
      const req = workspace
        ? { workspaceId: params.workspaceId, ...(params.agentPreset !== undefined ? { agentPreset: params.agentPreset } : {}) }
        : { cwd: root.rootReal, ...(params.agentPreset !== undefined ? { agentPreset: params.agentPreset } : {}) }
      created = await this.controller().create(req)
    } catch (error) {
      if (hostCode(error) === 'workspace/not-found') throw new BoostError('workspace/root_not_found', 'workspace not found')
      if (hostCode(error).startsWith('agent-preset/')) throw new BoostError('session/preset_unknown', 'agent preset is not installed')
      throw fromHostError(error)
    }
    if (!created || typeof created.sessionId !== 'string' || !created.sessionId) {
      throw new BoostError('server/internal', 'session creation returned no identity')
    }
    const result = {
      sessionId: created.sessionId,
      ...(typeof created.agentPreset === 'string' ? { agentPreset: created.agentPreset } : {}),
      createdAt: this.now(),
    }
    this.store.data.creates[params.clientRequestId] = { hash, at: this.now(), result }
    await this.store.save()
    return { ...result }
  }

  async sendMessage(params = {}) {
    const key = typeof params?.sessionId === 'string' && typeof params?.clientMessageId === 'string'
      ? `${params.sessionId}\u0000${params.clientMessageId}` : 'invalid'
    return await this.messageLock.run(key, async () => await this._sendMessage(params))
  }

  async _sendMessage(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) throw new BoostError('request/validation_failed', 'sessionId is required')
    if (typeof params.clientMessageId !== 'string' || !UUID_RE.test(params.clientMessageId)) {
      throw new BoostError('request/validation_failed', 'clientMessageId must be a lowercase UUID')
    }
    if (typeof params.text !== 'string' || params.text.trim() === '') {
      throw new BoostError('request/validation_failed', 'text must contain non-whitespace characters')
    }
    if (Buffer.byteLength(params.text, 'utf8') > this.config.maxMessageUtf8Bytes || [...params.text].length > 65536) {
      throw new BoostError('request/too_large', 'message text is too large')
    }
    const mode = params.mode ?? 'queue'
    if (mode !== 'queue' && mode !== 'steer') throw new BoostError('request/validation_failed', 'mode must be queue or steer')
    const { sha256Hex } = await import('./auth.js')
    const key = `${params.sessionId}\u0000${params.clientMessageId}`
    const hash = sha256Hex(JSON.stringify({ text: params.text, mode }))
    const prior = this.store.data.messages[key]
    if (prior) {
      if (prior.hash !== hash) throw new BoostError('request/idempotency_conflict', 'clientMessageId reused with different text or mode')
      return { accepted: true, clientMessageId: params.clientMessageId }
    }
    try {
      await this.controller().prompt({
        requestId: params.clientMessageId,
        sessionId: params.sessionId,
        mode,
        content: [{ type: 'text', text: params.text }],
      }, AbortSignal.timeout(ACTIVE_TIMEOUT_MS))
    } catch (error) {
      throw fromHostError(error)
    }
    this.store.data.messages[key] = { hash, at: this.now() }
    await this.store.save()
    return { accepted: true, clientMessageId: params.clientMessageId }
  }

  async cancel(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) throw new BoostError('request/validation_failed', 'sessionId is required')
    try {
      await this.controller().cancel({ sessionId: params.sessionId })
    } catch (error) {
      if (hostCode(error) === 'session/not-found') throw new BoostError('session/not_found', 'session not found')
      throw fromHostError(error)
    }
    return { accepted: true }
  }

  /** Read the live DSH inbox queue (empty for a cold session). */
  async queue(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) {
      throw new BoostError('request/validation_failed', 'sessionId is required')
    }
    const state = await this.dshState(params.sessionId)
    return { queue: queueView(state) }
  }

  /** Steer (send immediately) or remove one still-pending queued message. */
  async updateQueue(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) {
      throw new BoostError('request/validation_failed', 'sessionId is required')
    }
    if (typeof params.itemId !== 'string' || !params.itemId || params.itemId.length > 512) {
      throw new BoostError('request/validation_failed', 'itemId is required')
    }
    if (params.action !== 'steer' && params.action !== 'remove') {
      throw new BoostError('request/validation_failed', 'action must be steer or remove')
    }
    try {
      await this.controller().updateQueue({
        sessionId: params.sessionId,
        itemId: params.itemId,
        action: { kind: params.action },
      })
    } catch (error) {
      if (hostCode(error) === 'session/queue-item-not-found') {
        throw new BoostError('session/queue_item_not_found', 'queued item is no longer pending')
      }
      throw fromHostError(error)
    }
    let queue = null
    try { queue = queueView(await this.dshState(params.sessionId)) } catch {}
    return { accepted: true, ...(queue !== null ? { queue } : {}) }
  }

  /** Push a path-free queue snapshot to every phone watching this session. */
  async broadcastQueue(sessionId) {
    try {
      const state = await this.dshState(sessionId)
      const queue = queueView(state)
      const signature = JSON.stringify(queue)
      const previous = this.queueSignatures.get(sessionId)
      this.queueSignatures.set(sessionId, signature)
      if (previous === signature || (previous === undefined && queue.length === 0)) return
      this.hub.broadcastEphemeral(sessionId, { type: 'queue.updated', sessionId, queue })
    } catch {}
  }

  /**
   * Available DSH models and reasoning efforts for a session. Uses the same llm
   * registry as the desktop model picker; read-only and cold-safe.
   */
  async modelOptions(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) {
      throw new BoostError('request/validation_failed', 'sessionId is required')
    }
    await this.dshState(params.sessionId)
    const llm = this.svc('llm')
    const models = []
    let providers = []
    if (llm && typeof llm.listProviders === 'function') {
      try { providers = await llm.listProviders() } catch { providers = [] }
      for (const provider of Array.isArray(providers) ? providers : []) {
        if (!provider || typeof provider.id !== 'string') continue
        let list = []
        try { if (typeof llm.listModels === 'function') list = await llm.listModels(provider.id) } catch { list = [] }
        for (const m of Array.isArray(list) ? list : []) {
          if (!m || typeof m.id !== 'string') continue
          let info = null
          try { if (typeof llm.resolveModelInfo === 'function') info = await llm.resolveModelInfo(provider.id, m.id) } catch {}
          const efforts = []
          if (Array.isArray(info?.reasoning?.efforts)) {
            for (const effort of info.reasoning.efforts) {
              if (!effort || typeof effort.id !== 'string') continue
              efforts.push({
                id: effort.id,
                name: typeof effort.name === 'string' && effort.name ? effort.name : effort.id,
                ...(typeof effort.description === 'string' ? { description: effort.description } : {}),
              })
            }
          }
          const entry = {
            provider: provider.id, model: m.id,
            name: typeof m.name === 'string' && m.name ? m.name : m.id,
            reasoningEfforts: efforts,
          }
          if (typeof m.description === 'string') entry.description = m.description
          if (Array.isArray(m.inputModalities)) entry.inputModalities = m.inputModalities.filter(x => typeof x === 'string')
          if (info?.reasoning?.defaultEffort) entry.defaultReasoningEffort = String(info.reasoning.defaultEffort)
          models.push(entry)
        }
      }
    }
    let current = null
    try {
      const projection = await this.controller().projections({ sessionId: params.sessionId }, AbortSignal.timeout(ACTIVE_TIMEOUT_MS))
      const ms = projection?.values?.modelSelection
      const sel = ms?.next ?? ms?.lastUsed
      if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') {
        current = { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}) }
      }
    } catch {}
    if (!current) {
      try {
        const def = this.svc('agentDefaultModel')?.currentSelection?.()
        if (def && typeof def.provider === 'string' && typeof def.model === 'string') {
          current = { provider: def.provider, model: def.model, ...(def.reasoningEffort ? { reasoningEffort: String(def.reasoningEffort) } : {}) }
        }
      } catch {}
    }
    return { current, models }
  }

  async selectModel(params = {}) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) {
      throw new BoostError('request/validation_failed', 'sessionId is required')
    }
    if (typeof params.provider !== 'string' || !params.provider || typeof params.model !== 'string' || !params.model) {
      throw new BoostError('request/validation_failed', 'provider and model are required')
    }
    if (params.provider.length > 256 || params.model.length > 256) {
      throw new BoostError('request/validation_failed', 'provider or model is too long')
    }
    const request = { sessionId: params.sessionId, provider: params.provider, model: params.model }
    if (params.reasoningEffort !== undefined && params.reasoningEffort !== null && params.reasoningEffort !== '') {
      if (typeof params.reasoningEffort !== 'string' || params.reasoningEffort.length > 128) {
        throw new BoostError('request/validation_failed', 'reasoningEffort must be a string')
      }
      request.reasoningEffort = params.reasoningEffort
    }
    try {
      const value = await this.controller().selectModel(request)
      const selected = value?.selected ?? request
      return {
        selected: {
          provider: selected.provider, model: selected.model,
          ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
        },
      }
    } catch (error) {
      if (hostCode(error) === 'session/model-unavailable') {
        throw new BoostError('session/model_unavailable', 'selected model or reasoning effort is unavailable')
      }
      throw fromHostError(error)
    }
  }

  async history(params = {}, deviceId) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) throw new BoostError('request/validation_failed', 'sessionId is required')
    const limit = params.limit === undefined || params.limit === null ? this.config.defaultHistoryLimit : params.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.config.maxHistoryLimit) {
      throw new BoostError('request/validation_failed', `limit must be an integer from 1 to ${this.config.maxHistoryLimit}`)
    }
    const hasBefore = params.beforeSeq !== undefined && params.beforeSeq !== null
    const hasAfter = params.afterSeq !== undefined && params.afterSeq !== null
    if (hasBefore && hasAfter) throw new BoostError('request/validation_failed', 'beforeSeq and afterSeq are mutually exclusive')
    if (hasBefore && (!Number.isSafeInteger(params.beforeSeq) || params.beforeSeq < 1)) {
      throw new BoostError('request/validation_failed', 'beforeSeq must be an integer >= 1')
    }
    if (hasAfter && (!Number.isSafeInteger(params.afterSeq) || params.afterSeq < 0)) {
      throw new BoostError('request/validation_failed', 'afterSeq must be an integer >= 0')
    }
    const raw = await this.rawEvents(params.sessionId)
    const sorted = [...raw].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
    const all = []
    let nextSeq = 1
    for (const r of sorted) {
      const ev = normalizeDurableEvent(r, params.sessionId, nextSeq)
      if (!ev) continue
      all.push(ev)
      nextSeq++
    }
    const synced = await this.hub.syncFromSnapshot(params.sessionId, sorted)
    const epoch = synced.epoch
    const headSeq = all.length
    if (hasAfter) {
      if (typeof params.epoch !== 'string' || params.epoch !== epoch) {
        throw new BoostError('session/epoch_mismatch', 'session epoch does not match', { currentEpoch: epoch })
      }
    }
    let events
    if (hasAfter) {
      events = all.filter(e => e.seq > params.afterSeq).slice(0, limit)
    } else if (hasBefore) {
      events = all.filter(e => e.seq < params.beforeSeq).slice(-limit)
    } else {
      events = all.slice(-limit)
    }
    const hasMoreOlder = events.length > 0 && events[0].seq > 1
    const hasMoreNewer = events.length > 0 && events.at(-1).seq < headSeq
    const state = await this.runtimeView(params.sessionId, deviceId)
    return {
      sessionId: params.sessionId, epoch, headSeq, headCursor: `${epoch}:${headSeq}`,
      events, hasMoreOlder, hasMoreNewer, state,
    }
  }

  /** Ephemeral text/reasoning chunks from agent/assistant-stream. */
  onAssistantStream(payload) {
    const agent = payload?.agent, frame = payload?.frame
    if (!agent || !frame) return
    const sessionId = String(agent.id)
    if (frame.type === 'start') {
      this.attempts.set(String(frame.attemptId), {
        sessionId, turn: Number(frame.turn ?? 0), step: Number(frame.step ?? 0),
      })
      return
    }
    if (frame.type === 'end') { this.attempts.delete(String(frame.attemptId)); return }
    if (frame.type !== 'chunk' || !frame.chunk) return
    const chunk = frame.chunk
    if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return
    if (typeof chunk.text !== 'string' || chunk.text === '') return
    const meta = this.attempts.get(String(frame.attemptId))
    if (!meta) return
    this.hub.broadcastEphemeral(meta.sessionId, {
      type: 'assistant.delta', sessionId: meta.sessionId, attemptId: String(frame.attemptId),
      turn: meta.turn, step: meta.step,
      channel: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
      index: Number.isSafeInteger(chunk.index) && chunk.index >= 0 ? chunk.index : 0,
      delta: chunk.text, ts: Number.isFinite(frame.time) ? frame.time : this.now(),
    })
  }
}
