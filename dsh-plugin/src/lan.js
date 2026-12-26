import http from 'node:http'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { BoostError, errorEnvelope } from './errors.js'
import { parseBearer, tokenScope, UUID_RE, sha256Hex, TRANSFER_ID_RE, VERIFY_RE, INIT_RE } from './auth.js'
import { readBody, parseJsonObject, sendJson, sendError, isJsonType, isOctetType } from './http.js'

const RPC_METHODS = new Set([
  'health', 'session.list', 'session.create', 'session.history', 'session.sendMessage',
  'session.approveToolCall', 'session.cancel', 'workspace.list', 'workspace.download',
  'workspace.upload', 'workspace.delete', 'workspace.rename',
  'session.options', 'session.selectModel',
  'session.workspaces',
  'session.queue', 'session.updateQueue',
  'session.answerQuestion', 'questions.pending', 'notifications.pull',
  'file.offer', 'file.offerStatus', 'file.offers', 'file.acceptOffer', 'file.rejectOffer',
  'file.cancelOffer',
])
const BODY_LIMIT = 1_048_576

function rid() { return crypto.randomUUID() }
function normalizeIp(ip) { return String(ip ?? '').replace(/^::ffff:/, '') }
function mediaAccept(header) {
  if (typeof header !== 'string') return false
  return header.split(',').some(part => part.split(';')[0].trim().toLowerCase() === 'text/event-stream')
}
function contentDisposition(name) {
  const fallback = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/**
 * The single LAN-facing HTTP surface (TCP 18396 by default). This class is
 * deliberately independent of DSH internals: every handler resolves a fixed
 * whitelisted operation and never proxies arbitrary traffic.
 */
export class LanServer {
  constructor({ config, store, devices, approvals, sessions, workspaceRpc, workspaces, transfers, fileOffers, hub, notifier = null, avatar = null, now = Date.now, log = () => {} }) {
    this.notifier = notifier
    this.avatar = avatar
    this.config = config
    this.store = store
    this.devices = devices
    this.approvals = approvals
    this.sessions = sessions
    this.workspaceRpc = workspaceRpc
    this.ws = workspaces
    this.transfers = transfers
    this.fileOffers = fileOffers
    this.hub = hub
    this.now = now
    this.log = log
    this.port = config.lanPort
    this.server = null
    this.idem = new Map()
    this.inflight = new Map()
    this.authFails = new Map()
    this.pairHits = new Map()
    this.buckets = new Map()
  }

  async start() {
    this.server = http.createServer((req, res) => { void this._onRequest(req, res) })
    this.server.keepAliveTimeout = 60_000
    this.server.headersTimeout = 65_000
    this.server.requestTimeout = 0
    await new Promise((resolve, reject) => {
      const onError = e => { this.server?.off('listening', onListening); reject(e) }
      const onListening = () => { this.server?.off('error', onError); resolve() }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.config.lanPort, this.config.lanHost ?? '0.0.0.0')
    })
    this.port = this.server.address().port
    this.server.on('error', e => this.log('lan_server_error', { code: e.code ?? 'error' }))
    return this.port
  }

  async stop() {
    if (!this.server) return
    const srv = this.server
    this.server = null
    await new Promise(resolve => {
      try { srv.close(() => resolve()) } catch { resolve() }
      try { srv.closeAllConnections?.() } catch {}
      setTimeout(resolve, 1000).unref?.()
    })
  }

  clearDevice(deviceId) {
    for (const key of [...this.idem.keys()]) if (key.startsWith(`${deviceId}|`)) this.idem.delete(key)
    this.buckets.delete(deviceId)
  }

  _authAllowed(ip) {
    const now = this.now()
    const arr = (this.authFails.get(ip) ?? []).filter(t => now - t < 300_000)
    if (arr.length) this.authFails.set(ip, arr); else this.authFails.delete(ip)
    if (arr.length >= this.config.authFailureLimit) {
      const wait = Math.max(60, Math.ceil((arr[0] + 300_000 - now) / 1000))
      throw new BoostError('request/rate_limited', 'too many authentication failures', undefined, {
        headers: { 'Retry-After': String(wait) },
      })
    }
  }

  _authFailed(ip) {
    const arr = this.authFails.get(ip) ?? []
    arr.push(this.now())
    this.authFails.set(ip, arr)
  }

  _checkPairRate(ip) {
    const now = this.now()
    const arr = (this.pairHits.get(ip) ?? []).filter(t => now - t < 60_000)
    if (arr.length >= this.config.pairRequestsPerMinute) {
      this.pairHits.set(ip, arr)
      throw new BoostError('request/rate_limited', 'pairing endpoint rate limit exceeded', undefined, {
        headers: { 'Retry-After': String(Math.max(1, Math.ceil((arr[0] + 60_000 - now) / 1000))) },
      })
    }
    arr.push(now)
    this.pairHits.set(ip, arr)
  }

  _rpcBucket(deviceId) {
    const now = this.now()
    let b = this.buckets.get(deviceId)
    if (!b) this.buckets.set(deviceId, b = { tokens: this.config.rpcBurst, at: now })
    const elapsed = Math.max(0, now - b.at) / 1000
    b.tokens = Math.min(this.config.rpcBurst, b.tokens + elapsed * this.config.rpcRatePerSecond)
    b.at = now
    if (b.tokens < 1) throw new BoostError('request/rate_limited', 'RPC rate limit exceeded', undefined, { headers: { 'Retry-After': '1' } })
    b.tokens -= 1
  }

  _match(pathname, isPair, method) {
    const notAllowed = allow => new BoostError('request/method_not_allowed', 'method not allowed', undefined, { headers: { Allow: allow } })
    const methodGuard = allow => { if (!allow.includes(method)) throw notAllowed(allow.join(', ')) }
    if (isPair) {
      const m = /^\/remote\/pair\/(request|status|ack|code|initiate)$/.exec(pathname)
      if (!m) throw new BoostError('request/unknown_method', 'unknown pairing endpoint')
      methodGuard(['POST'])
      return { kind: 'pair', action: m[1] }
    }
    if (pathname.startsWith('/remote/rpc/')) {
      const methodName = pathname.slice('/remote/rpc/'.length)
      if (!RPC_METHODS.has(methodName)) throw new BoostError('request/unknown_method', 'unknown RPC method')
      methodGuard(['POST'])
      return { kind: 'rpc', method: methodName }
    }
    if (pathname === '/remote/events') {
      methodGuard(['GET'])
      return { kind: 'sse' }
    }
    if (pathname === '/remote/unpair') {
      methodGuard(['POST'])
      return { kind: 'unpair' }
    }
    let m = /^\/remote\/transfers\/([A-Za-z0-9_-]+)\/content$/.exec(pathname)
    if (m) {
      methodGuard(['GET'])
      return { kind: 'download', transferId: m[1] }
    }
    m = /^\/remote\/uploads\/([A-Za-z0-9_-]+)\/complete$/.exec(pathname)
    if (m) {
      methodGuard(['POST'])
      return { kind: 'upload-complete', transferId: m[1] }
    }
    m = /^\/remote\/uploads\/([A-Za-z0-9_-]+)$/.exec(pathname)
    if (m) {
      methodGuard(['GET', 'PUT', 'DELETE'])
      return { kind: 'upload', transferId: m[1], action: method }
    }
    throw new BoostError('request/unknown_method', 'unknown endpoint')
  }

  _lanHeaders(requestId) {
    return { 'X-Boost-Protocol': '1', ...(requestId ? { 'X-Request-Id': requestId } : {}) }
  }

  _sendError(res, requestId, error) {
    const e = error instanceof BoostError ? error : new BoostError('server/internal', 'internal server error')
    sendError(res, requestId, e, this._lanHeaders(requestId))
  }

  _success(requestId, result) {
    return { status: 200, payload: { ok: true, requestId, result } }
  }

  async _onRequest(req, res) {
    let requestId = typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'] ? req.headers['x-request-id'] : rid()
    try {
      const rawUrl = typeof req.url === 'string' ? req.url : '/'
      const qi = rawUrl.indexOf('?')
      const pathname = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl
      const search = qi >= 0 ? rawUrl.slice(qi + 1) : ''
      const method = String(req.method || 'GET').toUpperCase()
      if (!pathname.startsWith('/remote/')) throw new BoostError('request/unknown_method', 'endpoint not found')
      const ip = normalizeIp(req.socket.remoteAddress)
      this._authAllowed(ip)
      const bearer = parseBearer(req.headers.authorization)
      if (bearer.missing) throw new BoostError('auth/missing_token', 'Authorization Bearer token is required')
      if (bearer.invalid) {
        this._authFailed(ip)
        throw new BoostError('auth/invalid_token', 'authorization header is malformed')
      }
      const token = bearer.token
      const scope = tokenScope(token)
      const isPair = pathname.startsWith('/remote/pair/')
      let ticket, rec, verification, initiation
      if (isPair) {
        if (pathname === '/remote/pair/initiate') {
          if (scope !== 'initiation') {
            this._authFailed(ip)
            if (scope === 'permanent' || scope === 'control' || scope === 'pair' || scope === 'verification') {
              throw new BoostError('auth/wrong_scope', 'a pairing initiation token is required')
            }
            throw new BoostError('pair/invalid_ticket', 'pairing initiation token is invalid')
          }
          const m = INIT_RE.exec(token)
          if (!m || m[1] !== this.store.data.hub.deviceId) {
            this._authFailed(ip)
            throw new BoostError('pair/invalid_ticket', 'pairing initiation token is invalid')
          }
          initiation = { hubId: m[1] }
        } else if (pathname === '/remote/pair/code') {
          if (scope === 'permanent' || scope === 'control' || scope === 'pair') {
            this._authFailed(ip)
            throw new BoostError('auth/wrong_scope', 'a verification token is required for code pairing')
          }
          const m = VERIFY_RE.exec(token)
          if (scope !== 'verification' || !m || m[1] !== this.store.data.hub.deviceId) {
            this._authFailed(ip)
            throw new BoostError('pair/invalid_code', 'verification code is invalid')
          }
          verification = { hubId: m[1], code: m[2] }
        } else {
          if (scope === 'permanent' || scope === 'control') {
            this._authFailed(ip)
            throw new BoostError('auth/wrong_scope', 'permanent or control token cannot use pairing endpoints')
          }
          if (scope !== 'pair') {
            this._authFailed(ip)
            throw new BoostError('pair/invalid_ticket', 'pairing ticket is invalid')
          }
          try { ticket = this.devices.authenticatePairing(token) } catch (e) { this._authFailed(ip); throw e }
        }
      } else {
        if (scope === 'pair' || scope === 'control' || scope === 'verification' || scope === 'initiation') {
          this._authFailed(ip)
          throw new BoostError('auth/wrong_scope', 'this token cannot use the requested endpoint')
        }
        if (scope !== 'permanent') {
          this._authFailed(ip)
          throw new BoostError('auth/invalid_token', 'device token is invalid')
        }
        try { rec = this.devices.authenticatePermanent(token) } catch (e) { this._authFailed(ip); throw e }
      }
      if (req.headers.origin !== undefined) {
        this._authFailed(ip)
        throw new BoostError('request/forbidden_origin', 'browser origins are not accepted on the LAN data plane')
      }
      if (req.headers['x-boost-protocol'] !== '1') {
        throw new BoostError('protocol/unsupported_version', 'X-Boost-Protocol: 1 is required')
      }
      const route = this._match(pathname, isPair, method)
      if (isPair) this._checkPairRate(ip)
      if (route.kind === 'sse') {
        if (typeof req.headers['x-request-id'] !== 'string') { /* SSE does not need one */ }
        if (!mediaAccept(req.headers.accept)) throw new BoostError('request/not_acceptable', 'Accept must include text/event-stream')
        const sessionId = new URLSearchParams(search).get('sessionId')
        if (typeof sessionId !== 'string' || sessionId === '') throw new BoostError('request/validation_failed', 'sessionId query parameter is required')
        await this.hub.subscribe({
          sessionId, deviceId: rec.deviceId, deviceTokenId: rec.tokenId,
          lastEventId: req.headers['last-event-id'], res,
        })
        return
      }
      const idHeader = req.headers['x-request-id']
      if (typeof idHeader !== 'string' || !UUID_RE.test(idHeader)) {
        throw new BoostError('request/validation_failed', 'X-Request-Id must be a lowercase UUID')
      }
      requestId = idHeader
      if (route.kind === 'pair') {
        const raw = await this._readJsonRaw(req)
        const params = parseJsonObject(raw)
        let result
        if (route.action === 'request') result = await this.devices.pairRequest(ticket, params)
        else if (route.action === 'status') result = this.devices.pairStatus(ticket, params)
        else if (route.action === 'ack') result = this.devices.pairAck(ticket, params)
        else if (route.action === 'initiate') result = this.devices.initiatePairing(initiation, params)
        else {
          try {
            result = await this.devices.pairByCode(verification, params)
          } catch (e) {
            if (e instanceof BoostError && e.code === 'pair/invalid_code') this._authFailed(ip)
            throw e
          }
        }
        sendJson(res, 200, { ok: true, requestId, result }, this._lanHeaders(requestId))
        return
      }
      if (route.kind === 'rpc') {
        this._rpcBucket(rec.deviceId)
        const raw = await this._readJsonRaw(req)
        const obj = parseJsonObject(raw)
        if (!obj.params || typeof obj.params !== 'object' || Array.isArray(obj.params)) {
          throw new BoostError('request/validation_failed', 'params object is required')
        }
        const hash = sha256Hex(raw)
        const response = await this._idem(rec.deviceId, `rpc:${route.method}`, requestId, hash, async () => {
          const result = await this._rpc(route.method, obj.params, rec)
          return this._success(requestId, result)
        })
        sendJson(res, response.status, response.payload, { ...(response.headers ?? {}), ...this._lanHeaders(requestId) })
        return
      }
      if (route.kind === 'download') {
        await this._serveDownload(req, res, rec, route.transferId, requestId)
        return
      }
      if (route.kind === 'unpair') {
        await this._readJsonRaw(req).then(parseJsonObject)
        const result = await this.devices.revokeDevice(rec.deviceId, { reason: 'device_revoked' })
        sendJson(res, 200, { ok: true, requestId, result }, this._lanHeaders(requestId))
        return
      }
      if (route.kind === 'upload') {
        if (route.action === 'GET') {
          const result = await this.transfers.uploadStatus(rec.deviceId, route.transferId)
          sendJson(res, 200, { ok: true, requestId, result }, this._lanHeaders(requestId))
          return
        }
        if (route.action === 'DELETE') {
          const response = await this._idem(rec.deviceId, `upload.delete:${route.transferId}`, requestId, sha256Hex(''), async () =>
            this._success(requestId, await this.transfers.cancelUpload(rec.deviceId, route.transferId)))
          sendJson(res, response.status, response.payload, { ...(response.headers ?? {}), ...this._lanHeaders(requestId) })
          return
        }
        if (!isOctetType(req.headers['content-type'])) {
          req.resume()
          throw new BoostError('request/unsupported_media_type', 'Content-Type must be application/octet-stream')
        }
        const declaredRaw = req.headers['content-length']
        if (typeof declaredRaw !== 'string' || !/^\d+$/.test(declaredRaw)) {
          req.resume()
          throw new BoostError('transfer/invalid_range', 'Content-Length is required for chunks')
        }
        const declared = Number(declaredRaw)
        if (!Number.isSafeInteger(declared) || declared > this.config.maxChunkBytes) {
          req.resume()
          throw new BoostError('request/too_large', 'chunk exceeds maxChunkBytes')
        }
        const contentRange = req.headers['content-range']
        const chunkSha = req.headers['x-boost-chunk-sha256']
        const body = await readBody(req, this.config.maxChunkBytes)
        const hash = sha256Hex(Buffer.concat([body, Buffer.from(`\0${contentRange ?? ''}\0${chunkSha ?? ''}`)]))
        const response = await this._idem(rec.deviceId, `upload.put:${route.transferId}`, requestId, hash, async () =>
          this._success(requestId, await this.transfers.putChunk(rec.deviceId, route.transferId, {
            body, contentRange: typeof contentRange === 'string' ? contentRange : undefined,
            chunkSha256: typeof chunkSha === 'string' ? chunkSha : undefined,
          })))
        sendJson(res, response.status, response.payload, { ...(response.headers ?? {}), ...this._lanHeaders(requestId) })
        return
      }
      if (route.kind === 'upload-complete') {
        const raw = await this._readJsonRaw(req)
        parseJsonObject(raw)
        const hash = sha256Hex(raw)
        const response = await this._idem(rec.deviceId, `upload.complete:${route.transferId}`, requestId, hash, async () =>
          this._success(requestId, await this.transfers.completeUpload(rec.deviceId, route.transferId)))
        sendJson(res, response.status, response.payload, { ...(response.headers ?? {}), ...this._lanHeaders(requestId) })
        return
      }
      throw new BoostError('request/unknown_method', 'endpoint not found')
    } catch (error) {
      if (res.headersSent) {
        try { res.destroy() } catch {}
      } else {
        if (!(error instanceof BoostError)) this.log('lan_internal_error', { requestId })
        this._sendError(res, requestId, error)
      }
    }
  }

  async _readJsonRaw(req, limit = this.config.maxJsonBodyBytes) {
    if (!isJsonType(req.headers['content-type'])) {
      req.resume()
      throw new BoostError('request/unsupported_media_type', 'Content-Type must be application/json')
    }
    return await readBody(req, limit)
  }

  async _idem(deviceId, methodKey, requestId, hash, produce) {
    const key = `${deviceId}|${methodKey}|${requestId}`
    const cached = this.idem.get(key)
    if (cached) {
      if (cached.hash !== hash) throw new BoostError('request/idempotency_conflict', 'X-Request-Id was reused with a different request')
      return { status: cached.status, payload: cached.payload, headers: cached.headers }
    }
    const current = this.inflight.get(key)
    if (current) {
      if (current.hash !== hash) throw new BoostError('request/idempotency_conflict', 'X-Request-Id was reused with a different request')
      return await current.promise
    }
    const promise = (async () => {
      let response
      try {
        response = await produce()
      } catch (error) {
        const e = error instanceof BoostError ? error : new BoostError('server/internal', 'internal server error')
        if (!(error instanceof BoostError)) this.log('lan_handler_error', { requestId })
        response = { status: e.status, payload: errorEnvelope(requestId, e), headers: e.headers }
      }
      this.idem.set(key, { hash, status: response.status, payload: response.payload, headers: response.headers, at: this.now() })
      if (this.idem.size > 5000) {
        const cutoff = this.now() - 3600_000
        for (const [k, v] of this.idem) if (v.at < cutoff) this.idem.delete(k)
      }
      return response
    })()
    this.inflight.set(key, { hash, promise })
    try { return await promise } finally { this.inflight.delete(key) }
  }

  async _rpc(method, params, rec) {
    switch (method) {
      case 'health': {
        const hub = this.store.data.hub
        let avatar = null
        try { avatar = await this.avatar?.get?.() } catch { avatar = null }
        return {
          server: { name: 'boost-connecter', version: this.config.version, dshVersion: this.config.dshVersion },
          protocol: { version: 1, minSupported: 1 },
          hub: { deviceId: hub.deviceId, name: hub.name, ...(avatar?.dataUrl ? { avatar: { version: avatar.version, dataUrl: avatar.dataUrl } } : {}) },
          time: this.now(),
          capabilities: ['session.history', 'sse', 'upload.sha256', 'approval-owner'],
          workspaceRoots: this.ws.list(),
          limits: this.config.publicLimits,
        }
      }
      case 'session.list': return await this.sessions.list(params)
      case 'session.create': return await this.sessions.create(params)
      case 'session.history': return await this.sessions.history(params, rec.deviceId)
      case 'session.sendMessage': return await this.sessions.sendMessage(params)
      case 'session.cancel': return await this.sessions.cancel(params)
      case 'session.options': return await this.sessions.modelOptions(params)
      case 'session.selectModel': return await this.sessions.selectModel(params)
      case 'session.workspaces': return await this.sessions.workspaceOptions()
      case 'session.queue': return await this.sessions.queue(params)
      case 'session.updateQueue': return await this.sessions.updateQueue(params)
      case 'session.answerQuestion': return await this.approvals.answerQuestion(rec.deviceId, params)
      case 'questions.pending': return { items: this.approvals.pendingQuestionsForDevice(rec.deviceId) }
      case 'notifications.pull': return this.notifier ? this.notifier.pull(rec.deviceId, params?.afterSeq) : { items: [], cursor: 0 }
      case 'file.offer': return await this.fileOffers.offerFromPhone(rec.deviceId, params)
      case 'file.offerStatus': return await this.fileOffers.offerStatus(rec.deviceId, params)
      case 'file.offers': return await this.fileOffers.listForPhone(rec.deviceId, params)
      case 'file.acceptOffer': return await this.fileOffers.acceptPhone(rec.deviceId, params)
      case 'file.rejectOffer': return await this.fileOffers.rejectPhone(rec.deviceId, params)
      case 'file.cancelOffer': return await this.fileOffers.cancelOffer(rec.deviceId, params)
      case 'session.approveToolCall': return this.approvals.approve(rec.deviceId, params)
      case 'workspace.list': return await this.workspaceRpc.list(params)
      case 'workspace.delete': return await this.workspaceRpc.delete(params)
      case 'workspace.rename': return await this.workspaceRpc.rename(params)
      case 'workspace.download': return await this.transfers.createDownload(params, rec.deviceId)
      case 'workspace.upload': return await this.transfers.beginUpload(params, rec.deviceId)
      default: throw new BoostError('request/unknown_method', 'unknown RPC method')
    }
  }

  async _serveDownload(req, res, rec, transferId, requestId) {
    if (!TRANSFER_ID_RE.test(transferId)) throw new BoostError('transfer/not_found', 'transfer not found')
    const { ticket, fh, size } = await this.transfers.openDownload(rec.deviceId, transferId)
    let closed = false
    const close = async () => { if (!closed) { closed = true; await fh.close().catch(() => {}) } }
    let status = 200, start = 0, end = size - 1, partial = false
    try {
      const range = req.headers.range
      if (typeof range === 'string' && range.trim() !== '') {
        const h = range.trim()
        if (h.toLowerCase().startsWith('bytes=')) {
          if (!h.includes(',') && !/^bytes=-\d+$/i.test(h)) {
            const m = /^bytes=(\d+)-(\d*)$/i.exec(h)
            if (!m) throw new BoostError('transfer/invalid_range', 'invalid Range header')
            start = Number(m[1])
            if (!Number.isSafeInteger(start)) throw new BoostError('transfer/invalid_range', 'invalid Range header')
            if (m[2] !== '') {
              end = Number(m[2])
              if (!Number.isSafeInteger(end) || start > end) throw new BoostError('transfer/invalid_range', 'invalid Range bounds')
            } else {
              end = size - 1
            }
            if (start >= size) {
              throw new BoostError('transfer/range_not_satisfiable', 'range not satisfiable', { size }, {
                headers: { 'Content-Range': `bytes */${size}` },
              })
            }
            if (end >= size) end = size - 1
            status = 206; partial = true
          }
        }
      }
    } catch (e) {
      await close()
      throw e
    }
    const length = partial ? end - start + 1 : size
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': length,
      'Content-Disposition': contentDisposition(ticket.name),
      ETag: ticket.etag,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...this._lanHeaders(requestId),
    }
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    res.writeHead(status, headers)
    if (length === 0) {
      this.transfers.noteDownloadBytes(transferId, size)
      res.end(); await close(); return
    }
    const stream = fh.createReadStream({ start, end, autoClose: true })
    closed = true // the stream owns the fd from here on
    stream.on('error', () => { try { res.destroy() } catch {} })
    res.on('close', () => { if (!stream.destroyed) stream.destroy() })
    // Progress for the desktop transfer window: absolute file position reached.
    let position = start
    stream.on('data', chunk => {
      position += chunk.length
      try { this.transfers.noteDownloadBytes(transferId, position) } catch {}
    })
    stream.pipe(res)
  }
}
