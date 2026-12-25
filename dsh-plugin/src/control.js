import crypto from 'node:crypto'
import { BoostError, errorEnvelope } from './errors.js'
import { sameToken } from './auth.js'
import { readBody, sendJson, parseJsonObject, isJsonType } from './http.js'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const BODY_LIMIT = 1_048_576

function rid() { return crypto.randomUUID() }
function safeDecode(s) { try { return decodeURIComponent(s) } catch { return null } }

/**
 * Loopback-only management API (PROTOCOL.md section 7). The same dispatcher
 * serves TCP 127.0.0.1:28814 and the owner-only DSH bridge route; the latter
 * never forwards remote (`/remote/*`) traffic.
 */
export class ControlPlane {
  constructor({ store, devices, approvals, sessions, events, config, controlToken, lanHosts, now = Date.now, log = () => {} }) {
    this.store = store
    this.devices = devices
    this.approvals = approvals
    this.sessions = sessions
    this.events = events
    this.config = config
    this.controlToken = controlToken
    this.lanHosts = lanHosts
    this.now = now
    this.log = log
    this.port = config.controlPort
    this.dshOrigins = new Set(config.dshOrigins ?? [])
  }

  setPort(port) { this.port = port }
  addDshOrigin(origin) {
    try {
      const u = new URL(origin)
      this.dshOrigins.add(u.origin)
      const port = u.port || (u.protocol === 'https:' ? '443' : '80')
      if (u.hostname === '127.0.0.1') this.dshOrigins.add(`${u.protocol}//localhost:${port}`)
      if (u.hostname === 'localhost') this.dshOrigins.add(`${u.protocol}//127.0.0.1:${port}`)
    } catch {}
  }

  _allowedHost(host) {
    if (typeof host !== 'string') return false
    const h = host.toLowerCase()
    const p = this.port
    return h === `127.0.0.1:${p}` || h === `localhost:${p}` || h === `[::1]:${p}`
  }

  _allowedOrigin(origin) {
    if (typeof origin !== 'string' || origin === 'null') return false
    try {
      const u = new URL(origin)
      return (u.protocol === 'http:' || u.protocol === 'https:') && this.dshOrigins.has(u.origin)
    } catch { return false }
  }

  async _readControlJson(req) {
    if (req.method !== 'POST' && req.method !== 'PUT') return undefined
    const declared = Number(req.headers['content-length'])
    const transfer = req.headers['transfer-encoding'] !== undefined
    if ((!Number.isFinite(declared) || declared === 0) && !transfer) return {}
    if (!isJsonType(req.headers['content-type'])) {
      req.resume()
      throw new BoostError('request/unsupported_media_type', 'Content-Type must be application/json')
    }
    const buf = await readBody(req, BODY_LIMIT)
    if (buf.length === 0) return {}
    return parseJsonObject(buf)
  }

  async handleHttp(req, res) {
    const requestId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : rid()
    try {
      const remote = req.socket?.remoteAddress
      if (!remote || !LOOPBACK.has(remote)) throw new BoostError('control/forbidden', 'control plane is loopback only')
      if (req.method === 'OPTIONS') {
        sendJson(res, 405, errorEnvelope(requestId, new BoostError('request/method_not_allowed', 'method not allowed')),
          { Allow: 'GET, POST, PUT, DELETE' })
        return
      }
      if (!this._allowedHost(req.headers.host) || (req.headers.origin !== undefined && !this._allowedOrigin(req.headers.origin))) {
        throw new BoostError('control/forbidden', 'request is not from an allowed local origin')
      }
      const presented = req.headers['x-boost-control']
      const expected = this.controlToken
      // Compare even when the header is missing so absence and mismatch cost the same.
      const ok = sameToken(typeof presented === 'string' ? presented : '', expected ?? '')
      if (!ok) throw new BoostError('control/invalid_token', 'control token is missing or invalid')
      const rawUrl = typeof req.url === 'string' ? req.url : '/'
      const qi = rawUrl.indexOf('?')
      const pathname = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl
      const search = new URLSearchParams(qi >= 0 ? rawUrl.slice(qi + 1) : '')
      const body = await this._readControlJson(req)
      const result = await this.dispatch(req.method, pathname, search, body)
      sendJson(res, 200, { ok: true, requestId, result }, { 'X-Request-Id': requestId })
    } catch (e) {
      const err = e instanceof BoostError ? e : new BoostError('server/internal', 'internal server error')
      if (!(e instanceof BoostError)) this.log('control_internal_error', { requestId })
      sendJson(res, err.status, errorEnvelope(requestId, err), { ...(err.headers ?? {}), 'X-Request-Id': requestId })
    }
  }

  /** Owner-only DSH UI bridge entry point; callers are already authenticated by DSH. */
  async dispatchInternal(method, pathname, search, body) {
    return await this.dispatch(method, pathname, search, body)
  }

  async _requireSession(sessionId) {
    try { await this.sessions.dshState(sessionId) } catch (e) {
      if (e instanceof BoostError && e.code === 'session/not_found') throw new BoostError('session/not_found', 'session not found')
      throw e
    }
  }

  async dispatch(method, pathname, search, body) {
    const m = method || 'GET'
    const wrongMethod = allow => new BoostError('request/method_not_allowed', 'method not allowed', undefined, { headers: { Allow: allow } })
    if (pathname === '/control/health') {
      if (m !== 'GET') throw wrongMethod('GET')
      const hub = this.store.data.hub
      return { version: this.config.version, protocol: 1, hub: { deviceId: hub.deviceId, name: hub.name }, time: this.now() }
    }
    if (pathname === '/control/pairings') {
      if (m !== 'POST') throw wrongMethod('POST')
      const hosts = this.lanHosts ? this.lanHosts() : []
      return await this.devices.createPairing({ hosts })
    }
    let mm = /^\/control\/pairings\/([A-Za-z0-9_-]+)$/.exec(pathname)
    if (mm) {
      const pairId = mm[1]
      if (m === 'GET') return this.devices.controlPairing(pairId)
      if (m === 'DELETE') return this.devices.cancelPairing(pairId)
      throw wrongMethod('GET, DELETE')
    }
    mm = /^\/control\/pairings\/([A-Za-z0-9_-]+)\/(confirm|reject)$/.exec(pathname)
    if (mm) {
      if (m !== 'POST') throw wrongMethod('POST')
      if (mm[2] === 'confirm') return await this.devices.confirmPairing(mm[1], body ?? {})
      return this.devices.rejectPairing(mm[1], body ?? {})
    }
    if (pathname === '/control/devices') {
      if (m !== 'GET') throw wrongMethod('GET')
      const include = search?.get('includeRevoked')
      if (include !== null && include !== undefined && include !== 'true' && include !== 'false') {
        throw new BoostError('request/validation_failed', 'includeRevoked must be true or false')
      }
      return { devices: this.devices.listDevices(include === 'true') }
    }
    if (pathname === '/control/devices/revoke-all') {
      if (m !== 'POST') throw wrongMethod('POST')
      return await this.devices.revokeAll()
    }
    mm = /^\/control\/devices\/([^/]+)\/revoke$/.exec(pathname)
    if (mm) {
      if (m !== 'POST') throw wrongMethod('POST')
      const deviceId = safeDecode(mm[1])
      if (!deviceId) throw new BoostError('request/validation_failed', 'invalid deviceId')
      return await this.devices.revokeDevice(deviceId)
    }
    mm = /^\/control\/sessions\/([^/]+)\/approval-owner$/.exec(pathname)
    if (mm) {
      const sessionId = safeDecode(mm[1])
      if (!sessionId) throw new BoostError('request/validation_failed', 'invalid sessionId')
      if (m === 'GET') {
        await this._requireSession(sessionId)
        return { sessionId, approvalOwner: this.approvals.ownerFor(sessionId) }
      }
      if (m === 'PUT') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BoostError('request/validation_failed', 'JSON body required')
        if (body.mode !== 'desktop' && body.mode !== 'remote') throw new BoostError('request/validation_failed', 'mode must be desktop or remote')
        await this._requireSession(sessionId)
        let owner
        if (body.mode === 'desktop') {
          owner = { mode: 'desktop' }
        } else {
          if (typeof body.deviceId !== 'string' || !body.deviceId) {
            throw new BoostError('request/validation_failed', 'deviceId is required for remote approval')
          }
          if (!this.approvals.isDeviceActive(body.deviceId)) {
            throw new BoostError('control/invalid_state', 'device is not paired', { reason: 'device_not_paired' })
          }
          owner = { mode: 'remote', deviceId: body.deviceId }
        }
        this.approvals.setOwner(sessionId, owner)
        return { sessionId, approvalOwner: this.approvals.ownerFor(sessionId) }
      }
      throw wrongMethod('GET, PUT')
    }
    throw new BoostError('control/not_found', 'control endpoint not found')
  }
}
