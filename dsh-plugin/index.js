/**
 * Boost Connecter — DSH Host plugin.
 *
 * Two independent listeners: LAN data plane on 0.0.0.0:18396 (mobile only) and
 * the loopback-only control plane on 127.0.0.1:28814. The DSH main Web port is
 * never proxied or exposed; a small owner-only bridge on that authenticated
 * origin lets the bundled sidebar panel invoke the control plane in-process.
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { Store } from './src/store.js'
import { normalizeConfig } from './src/constants.js'
import { CONTROL_RE, newControlToken } from './src/auth.js'
import { BoostError, errorEnvelope } from './src/errors.js'
import { Workspaces } from './src/paths.js'
import { WorkspaceRpc } from './src/workspace.js'
import { Transfers } from './src/transfers.js'
import { FileOffers } from './src/file-offers.js'
import { Notifier } from './src/notifications.js'
import { createWindowPin, showDesktopToast } from './src/window-focus.js'
import { createAccountAvatar } from './src/avatar.js'
import { ApprovalBridge } from './src/approvals.js'
import { EventHub } from './src/events.js'
import { Sessions } from './src/sessions.js'
import { Devices } from './src/devices.js'
import { ControlPlane } from './src/control.js'
import { LanServer } from './src/lan.js'
import { Discovery, lanAddresses } from './src/discovery.js'
import { sendJson } from './src/http.js'

export const name = 'boost-connecter'

function safeLog(ctx) {
  return (event, fields = {}) => {
    try {
      const text = `boost-connecter ${event}${Object.keys(fields).length ? ' ' + JSON.stringify(fields) : ''}`
      if (typeof ctx.logger?.info === 'function') ctx.logger.info(text)
    } catch {}
  }
}

async function controlTokenFor(ctx, dataDir) {
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials
  if (credentials && typeof credentials.readRecord === 'function' && typeof credentials.modifyRecord === 'function') {
    const key = 'boost-connecter/control'
    try {
      const current = await credentials.readRecord(key)
      const existing = current?.payload?.token
      if (typeof existing === 'string' && CONTROL_RE.test(existing)) return existing
      let created = null
      await credentials.modifyRecord(key, async old => {
        const oldToken = old?.payload?.token
        if (typeof oldToken === 'string' && CONTROL_RE.test(oldToken)) { created = oldToken; return old }
        created = newControlToken()
        return { kind: 'grant', payload: { token: created } }
      })
      if (typeof created === 'string' && CONTROL_RE.test(created)) return created
    } catch {}
  }
  // No credential service (or it failed): keep a fresh process-local token.
  // It is never written into state.json, so no plaintext control secret is persisted.
  return newControlToken()
}

class Runtime {
  constructor(ctx, rawConfig) {
    this.ctx = ctx
    this.rawConfig = rawConfig
    this.log = safeLog(ctx)
    this.stopped = false
    this.controlServer = null
    this.timer = null
    this.listeners = []
  }

  services(name) {
    try { return typeof this.ctx.get === 'function' ? this.ctx.get(name) : this.ctx[name] } catch { return undefined }
  }

  async start() {
    const raw = this.rawConfig ?? {}
    const wdSvc = this.services('workingDirectory')
    const defaultDir = typeof raw.defaultWorkspaceRoot === 'string' && raw.defaultWorkspaceRoot
      ? raw.defaultWorkspaceRoot
      : (typeof wdSvc?.defaultDirectory === 'string' ? wdSvc.defaultDirectory : process.cwd())
    this.config = normalizeConfig(raw, { defaultDir })
    const dataDir = typeof raw.dataDir === 'string' && raw.dataDir
      ? path.resolve(raw.dataDir)
      : (process.env.BOOST_CONNECTER_DATA_DIR || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'boost-connecter'))
    this.dataDir = dataDir

    this.store = new Store(dataDir)
    await this.store.init()
    await this.store.ensureHub(this.config.hubName)
    // v1.2: pairing history (revoked tombstones) is discarded; only successful
    // active pairings remain in the DSH device list and persisted state.
    this.store.data.devices = this.store.data.devices.filter(d => !d.revokedAt)
    this.store.prune()
    await this.store.save()

    this.ws = await Workspaces.create(this.config.workspaceRoots)
    const downloadsDir = process.env.BOOST_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads')
    let downloadsReal = null
    try {
      await fsp.mkdir(downloadsDir, { recursive: true })
      downloadsReal = await fsp.realpath(downloadsDir)
    } catch {}
    if (downloadsReal) this.ws.byId.set('r_downloads', { rootId: 'r_downloads', label: 'Downloads', rootReal: downloadsReal })
    // Private staging area for files chosen or dropped in the desktop floating
    // window. It is a hidden root: never listed by workspace.list and never
    // reachable from the phone's workspace RPCs (which only know listed roots).
    const outboxDir = path.join(dataDir, 'outbox')
    let outboxReal = null
    try {
      await fsp.mkdir(outboxDir, { recursive: true })
      outboxReal = await fsp.realpath(outboxDir)
    } catch {}
    if (outboxReal) this.ws.byId.set('r_outbox', { rootId: 'r_outbox', label: 'Outbox', rootReal: outboxReal })
    this.outboxReal = outboxReal
    this.notifier = new Notifier()
    // Tests (and headless hosts) can opt out of the Windows window helper.
    this.windowPin = raw.noWindowPin === true ? { set() {} } : createWindowPin()
    this.workspaceRpc = new WorkspaceRpc(this.ws)
    this.transfers = new Transfers({ store: this.store, workspaces: this.ws, config: this.config })
    await this.transfers.initRecovery()
    this.fileOffers = new FileOffers({
      store: this.store, workspaces: this.ws, transfers: this.transfers, config: this.config,
      downloadsRootId: 'r_downloads', outboxDir: outboxReal, outboxRootId: outboxReal ? 'r_outbox' : undefined,
      notify: n => this.emitNotification(n), windowPin: mode => this.windowPin.set(mode),
      // Native Windows toast so the user notices an incoming phone file even if DSH is hidden.
      desktopToast: (title, body) => { if (raw.noWindowPin !== true) showDesktopToast(title, body) },
      log: this.log,
    })
    // A phone -> PC offer that was still pending before this restart gets the
    // same foreground + topmost treatment as a fresh one.
    this.fileOffers.syncWindowPin()

    let sessions
    this.hub = new EventHub({
      store: this.store, config: this.config,
      loadRaw: async sessionId => await sessions.rawEvents(sessionId),
      runtimeView: async (sessionId, deviceId) => await sessions.runtimeView(sessionId, deviceId),
      log: this.log,
    })
    this.approvals = new ApprovalBridge({ store: this.store, events: this.hub, config: this.config, log: this.log, notify: n => this.emitNotification(n) })
    // Used to deliver a late answer to a timed ask_user_question that already
    // returned DSH's `pending` result.
    this.approvals.getUserQuestions = () => this.services('userQuestions')
    sessions = new Sessions({
      services: this.ctx, workspaces: this.ws, store: this.store, config: this.config,
      approvals: this.approvals, hub: this.hub, log: this.log,
    })
    this.sessions = sessions
    this.devices = new Devices({
      store: this.store, config: this.config, events: this.hub, approvals: this.approvals,
      transfers: this.transfers, log: this.log,
    })
    this.controlToken = await controlTokenFor(this.ctx, dataDir)
    // Windows account picture shown on the phone's computer card. Best effort:
    // tests and non-Windows hosts simply get no avatar (letter fallback).
    this.hubAvatar = raw.hubAvatar ?? (raw.noAvatar === true ? null : createAccountAvatar())

    let lan
    const lanHosts = () => lanAddresses().map(ip => `${ip}:${lan.port}`)
    this.control = new ControlPlane({
      store: this.store, devices: this.devices, approvals: this.approvals, sessions: this.sessions,
      events: this.hub, config: this.config, controlToken: this.controlToken,
      lanHosts, log: this.log,
    })
    lan = new LanServer({
      config: this.config, store: this.store, devices: this.devices, approvals: this.approvals,
      sessions: this.sessions, workspaceRpc: this.workspaceRpc, workspaces: this.ws,
      transfers: this.transfers, fileOffers: this.fileOffers, hub: this.hub, notifier: this.notifier, log: this.log,
      avatar: this.hubAvatar,
    })
    this.lan = lan
    this.devices.lanHosts = lanHosts
    this.devices.onRevoke = deviceId => lan.clearDevice(deviceId)
    this.devices.onRevoke = deviceId => { lan.clearDevice(deviceId); this.fileOffers.revokeDevice(deviceId) }

    await lan.start()
    this.controlServer = http.createServer((req, res) => { void this.control.handleHttp(req, res) })
    await new Promise((resolve, reject) => {
      const onErr = e => { this.controlServer?.off('listening', onOk); reject(e) }
      const onOk = () => { this.controlServer?.off('error', onErr); resolve() }
      this.controlServer.once('error', onErr)
      this.controlServer.once('listening', onOk)
      this.controlServer.listen(this.config.controlPort, '127.0.0.1')
    })
    this.control.setPort(this.controlServer.address().port)

    this.discovery = new Discovery({ config: this.config, store: this.store, port: lan.port, log: this.log })
    try { await this.discovery.start() } catch (e) { this.log('discovery_start_failed', { code: e.code ?? 'error' }) }

    // Register live DSH feeds. Each listener is owned by this plugin's effect.
    this._listen('approval/request', (req, next) => this.approvals.handleRequest(req, next), { prepend: true })
    this._listen('user-questions/request', (req, next) => this.approvals.handleQuestionRequest(req, next), { prepend: true })
    this._listen('session/event', (session, event) => {
      try { if (session && typeof session.id === 'string' && event) this.hub.onSessionEvent(session.id, event) } catch {}
      try {
        if (session && typeof session.id === 'string' && event
          && ['agent/inbox/spliced', 'turn/start', 'turn/end', 'user/message'].includes(event.type)) {
          void this.sessions.broadcastQueue(session.id)
        }
        // A finished turn triggers an AI-summarised phone notification.
        if (session && typeof session.id === 'string' && event && event.type === 'turn/end') {
          const reasonKind = event.data && event.data.reason && typeof event.data.reason === 'object'
            ? String(event.data.reason.kind || 'completed') : 'completed'
          void this.notifyTurnEnd(session.id, reasonKind)
        }
      } catch {}
    })
    this._listen('agent/assistant-stream', payload => {
      try { this.sessions.onAssistantStream(payload) } catch {}
    })

    // One-time startup hygiene: archive historical empty "新会话" shells that
    // never received any durable user/assistant/tool event.
    try {
      setTimeout(() => {
        void this.sessions.cleanupEmptySessions()
          .then(r => { if (r.archived > 0) this.log('empty_sessions_archived', { count: r.archived }) })
          .catch(() => {})
      }, 2_000).unref?.()
    } catch {}

    this._registerWebBridge()

    const interval = Math.max(15_000, Math.min(60_000, this.config.heartbeatMs))
    this.timer = setInterval(() => {
      void this.transfers.cleanupExpired().catch(() => {})
      void this.fileOffers.cleanupExpired().catch(() => {})
      this.store.prune()
    }, interval)
    this.timer.unref?.()
    this.log('started', { lanPort: lan.port, controlPort: this.control.port, roots: this.ws.list().length })
    return this
  }

  _listen(event, handler, options) {
    if (typeof this.ctx.on !== 'function') return
    const dispose = this.ctx.on(event, handler, options)
    if (typeof dispose === 'function') this.listeners.push(dispose)
  }

  _servicesForTest() { return this.ctx }

  /** Queue a short notification for one device, or for every active paired device. */
  emitNotification({ kind, title, body, sessionId, deviceId } = {}) {
    try {
      const active = this.store.data.devices.filter(d => !d.revokedAt && d.generation === this.store.data.authGeneration)
      const ids = deviceId ? active.filter(d => d.deviceId === deviceId).map(d => d.deviceId) : active.map(d => d.deviceId)
      if (ids.length) this.notifier.emit(ids, { kind, title, body, sessionId })
    } catch {}
  }

  /**
   * A DSH turn ended: let the default model briefly summarise the last assistant
   * message (one short sentence), falling back to a trimmed plain extract.
   */
  async notifyTurnEnd(sessionId, reasonKind = 'completed') {
    try {
      if (this.store.data.devices.filter(d => !d.revokedAt && d.generation === this.store.data.authGeneration).length === 0) return
      const list = await this.sessions.list({ limit: 200, cursor: null })
      const row = (list.items || []).find(x => x.sessionId === sessionId)
      if (!row) return // subagent / hidden sessions never notify the phone
      const raw = await this.sessions.rawEvents(sessionId)
      let last = ''
      for (let i = raw.length - 1; i >= 0; i--) {
        const ev = raw[i]
        if (ev.type === 'assistant/message') {
          const msg = (ev.data && ev.data.message) || ev.data || {}
          const parts = []
          for (const b of (Array.isArray(msg.content) ? msg.content : [])) {
            if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
          }
          last = parts.join('\n').trim()
          if (last) break
        }
        if (ev.type === 'turn/start') break
      }
      if (!last) return
      const title = String(row.title || '会话').slice(0, 60)
      const prefix = reasonKind === 'aborted' ? '对话已中断' : reasonKind === 'error' ? '对话出错' : '对话已完成'
      const summary = await this.summarizeText(title, last)
      this.emitNotification({ kind: 'turn', title: prefix + ' · ' + title, body: summary, sessionId })
    } catch {}
  }

  async summarizeText(title, text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim()
    const fallback = [...clean.replace(/[#*`>_|]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('')
    try {
      const llm = this.services('llm')
      if (!llm || typeof llm.stream !== 'function') return fallback
      let provider = '', model = ''
      try {
        const sel = this.services('agentDefaultModel')?.currentSelection?.()
        if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') { provider = sel.provider; model = sel.model }
      } catch {}
      if (!provider) {
        let providers = []
        try { providers = await llm.listProviders() } catch {}
        for (const p of (Array.isArray(providers) ? providers : [])) {
          try {
            const models = await llm.listModels(p.id)
            if (Array.isArray(models) && models.length) { provider = p.id; model = models[0].id; break }
          } catch {}
        }
      }
      if (!provider || !model) return fallback
      let out = ''
      const stream = llm.stream({
        provider, model,
        system: '你是通知摘要助手。请用简体中文把 AI 助手的回复概括成一句不超过 60 字、最重要的结论或进展；只用纯文本，不要 Markdown、引号或前缀。',
        messages: [{ role: 'user', content: [{ type: 'text', text: (title ? '会话：' + title + '\n' : '') + clean.slice(0, 4000) }] }],
        maxTokens: 180, temperature: 0.2, purpose: 'boost-notification-summary',
      })
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
        if (chunk && (chunk.type === 'finish' || chunk.type === 'error')) break
        if (out.length > 240) break
      }
      const summary = [...out.replace(/\s+/g, ' ').replace(/^["“”'`]+|["“”'`]+$/g, '').trim()].slice(0, 100).join('')
      return summary || fallback
    } catch { return fallback }
  }

  _registerWebBridge() {
    const web = this.services('webServer')
    if (!web || typeof web.register !== 'function') return
    try {
      const origin = typeof web.getOrigin === 'function' ? web.getOrigin() : undefined
      if (origin) this.control.addDshOrigin(origin)
    } catch {}
    if (Number.isInteger(web.port)) {
      this.control.addDshOrigin(`http://127.0.0.1:${web.port}`)
      this.control.addDshOrigin(`http://localhost:${web.port}`)
    }
    const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    const admitted = (req, peer) => {
      const remote = req.socket?.remoteAddress
      if (!remote || !LOOPBACK.has(remote)) return false
      const origin = req.headers.origin
      if (origin && origin !== 'null') {
        try { if (new URL(origin).host !== req.headers.host) return false } catch { return false }
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') return false
      return peer !== undefined && peer?.principal?.kind === 'owner'
        && peer.interactions === 'answer' && peer.signal?.aborted === false
    }
    const apiBase = '/boost-connecter/api'
    const handler = async (req, res, peer) => {
      const requestId = crypto.randomUUID()
      if (!admitted(req, peer)) {
        sendJson(res, 403, errorEnvelope(requestId, new BoostError('control/forbidden', 'owner-only local bridge')), { 'X-Request-Id': requestId })
        return
      }
      try {
        const url = new URL(req.url || apiBase, 'http://127.0.0.1')
        if (!url.pathname.startsWith(apiBase)) throw new BoostError('control/not_found', 'not found')
        const sub = url.pathname.slice(apiBase.length) || '/'
        if (sub.startsWith('/remote') || sub.includes('..')) throw new BoostError('control/not_found', 'not found')
        if (sub === '/sessions' && req.method === 'GET') {
          // Internal UI helper on the DSH-authenticated origin only. The phone-facing
          // control plane keeps its fixed route table in src/control.js.
          const list = await this.sessions.list({ limit: 200, cursor: null })
          sendJson(res, 200, { ok: true, requestId, result: { items: list.items } }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/pairing-alert' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, requestId, result: { ticket: this.devices.pairingAlert() } }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/file-offer' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, requestId, result: {
            offer: this.fileOffers.pcPendingOffer(), keepDirectory: this.store.data.fileKeepDirectory === true,
          } }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/file-offer/roots' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, requestId, result: { roots: this.ws.list() } }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/file-offer/files' && req.method === 'GET') {
          const list = await this.workspaceRpc.list({
            rootId: url.searchParams.get('rootId') ?? '',
            path: url.searchParams.get('path') ?? '',
            limit: 500,
          })
          sendJson(res, 200, { ok: true, requestId, result: list }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/file-offer/outgoing' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, requestId, result: {
            items: this.fileOffers.outgoingPcOffers(),
            receiving: this.fileOffers.activeReceives(),
            maxUploadBytes: this.config.maxUploadBytes,
          } }, { 'X-Request-Id': requestId })
          return
        }
        if (sub === '/file-offer/upload' && req.method === 'POST') {
          // Raw octet-stream upload from the desktop web UI, streamed directly to
          // the private outbox; never buffered and never parsed as JSON.
          const length = Number(req.headers['content-length'])
          let offer
          try {
            offer = await this.fileOffers.offerFromBrowserStream(
              url.searchParams.get('name') ?? '', req,
              { contentLength: Number.isSafeInteger(length) ? length : undefined, deviceId: url.searchParams.get('deviceId') ?? '' },
            )
          } catch (e) {
            try { req.resume() } catch {}
            throw e
          }
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 200, { ok: true, requestId, result: offer }, { 'X-Request-Id': requestId })
          }
          return
        }
        let body
        if (req.method === 'POST' || req.method === 'PUT') {
          const chunks = []
          let total = 0
          for await (const chunk of req) {
            total += chunk.length
            if (total > 1_048_576) throw new BoostError('request/too_large', 'request body is too large')
            chunks.push(chunk)
          }
          const raw = Buffer.concat(chunks, total)
          if (raw.length) {
            try { body = JSON.parse(raw.toString('utf8')) } catch { throw new BoostError('request/malformed', 'invalid JSON body') }
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BoostError('request/malformed', 'body must be an object')
          } else body = {}
        }
        let result
        if (req.method === 'POST' && sub === '/file-offer/accept') {
          result = await this.fileOffers.acceptPc(body ?? {})
        } else if (req.method === 'POST' && sub === '/file-offer/reject') {
          result = await this.fileOffers.rejectPc(body ?? {})
        } else if (req.method === 'POST' && sub === '/file-offer/send') {
          result = await this.fileOffers.offerFromPc(body ?? {})
        } else if (req.method === 'POST' && sub === '/file-offer/cancel') {
          result = await this.fileOffers.cancelFromPc(body ?? {})
        } else if (req.method === 'POST' && sub === '/file-settings') {
          this.store.data.fileKeepDirectory = body?.keepDirectory === true
          await this.store.save()
          result = { keepDirectory: this.store.data.fileKeepDirectory }
        } else {
          result = await this.control.dispatchInternal(req.method, `/control${sub}`, url.searchParams, body)
        }
        sendJson(res, 200, { ok: true, requestId, result }, { 'X-Request-Id': requestId })
      } catch (e) {
        const err = e instanceof BoostError ? e : new BoostError('server/internal', 'internal server error')
        sendJson(res, err.status, errorEnvelope(requestId, err), { ...(err.headers ?? {}), 'X-Request-Id': requestId })
      }
    }
    const dispose = web.register({ kind: 'prefix', path: apiBase, auth: 'required', handler })
    if (typeof dispose === 'function') this.listeners.push(dispose)
    else this.ctx.effect?.(() => dispose)
  }

  async stop() {
    if (this.stopped) return
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    try { this.hub?.closeAll('shutdown') } catch {}
    try { this.approvals?.shutdown() } catch {}
    try { this.devices?.stop() } catch {}
    try { this.discovery?.stop() } catch {}
    // Give the draining frames one turn to leave the socket before closeAllConnections.
    await new Promise(r => { const t = setTimeout(r, 50); t.unref?.() })
    try { await this.lan?.stop() } catch {}
    if (this.controlServer) {
      const srv = this.controlServer
      this.controlServer = null
      await new Promise(resolve => {
        try { srv.close(() => resolve()) } catch { resolve() }
        try { srv.closeAllConnections?.() } catch {}
        setTimeout(resolve, 1000).unref?.()
      })
    }
    for (const dispose of this.listeners.splice(0)) {
      try { if (typeof dispose === 'function') await dispose() } catch {}
    }
    try { await this.store?.save() } catch {}
    this.log('stopped')
  }
}

export async function apply(ctx, config = {}) {
  const runtime = new Runtime(ctx, config)
  await runtime.start()
  const dispose = async () => { await runtime.stop() }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'boost-connecter: runtime lifecycle')
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => { void dispose() })
  }
  // Cordis treats a plugin's return value as an Effect; the runtime is owned
  // through the registered disposer above, so do not return the object here.
  return undefined
}

export { Runtime }
// v1.4.1: blank-session filter + history pagination release marker
