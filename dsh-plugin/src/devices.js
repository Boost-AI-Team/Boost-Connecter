import {
  newPermanentToken, newPairTicket, newPairId, hashToken, sameToken,
  computeSas, PAIR_ID_RE, UUID_RE,
} from './auth.js'
import { BoostError } from './errors.js'
import { makeQrSvg } from './qrcodegen.js'

const TERMINAL_PAIR = new Set(['completed', 'rejected', 'expired', 'cancelled'])

function codepointLength(s) { return [...s].length }
function sanitizeText(s, max) {
  return String(s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

function publicDevice(d) {
  const out = { deviceId: d.deviceId, name: d.name, platform: d.platform, appVersion: d.appVersion }
  if (d.model !== undefined && d.model !== '') out.model = d.model
  return out
}

function validateDevice(device) {
  if (!device || typeof device !== 'object' || Array.isArray(device)) {
    throw new BoostError('request/validation_failed', 'device object is required')
  }
  if (typeof device.deviceId !== 'string' || !UUID_RE.test(device.deviceId)) {
    throw new BoostError('request/validation_failed', 'deviceId must be a lowercase UUID')
  }
  if (typeof device.name !== 'string') throw new BoostError('request/validation_failed', 'device.name is required')
  const name = sanitizeText(device.name, 64)
  if (codepointLength(device.name.trim()) < 1 || codepointLength(device.name.trim()) > 64 || !name) {
    throw new BoostError('request/validation_failed', 'device.name must contain 1 to 64 characters')
  }
  if (device.platform !== 'android') throw new BoostError('request/validation_failed', 'device.platform must be android')
  if (typeof device.appVersion !== 'string' || codepointLength(device.appVersion) < 1 || codepointLength(device.appVersion) > 32) {
    throw new BoostError('request/validation_failed', 'device.appVersion must contain 1 to 32 characters')
  }
  if (device.model !== undefined && (typeof device.model !== 'string' || codepointLength(device.model) > 64)) {
    throw new BoostError('request/validation_failed', 'device.model must contain at most 64 characters')
  }
  if (device.protocolVersion !== 1) throw new BoostError('request/validation_failed', 'device.protocolVersion must be 1')
  return {
    deviceId: device.deviceId, name,
    platform: 'android',
    ...(device.model !== undefined && device.model !== '' ? { model: sanitizeText(device.model, 64) } : {}),
    appVersion: sanitizeText(device.appVersion, 32),
  }
}

/**
 * Pairing state machine, permanent-token issuance, device auth and revocation.
 * Pairing tickets and plaintext permanent tokens exist only in this process's
 * memory; disk stores only tokenHash and public device metadata.
 */
export class Devices {
  constructor({ store, config, events, approvals, transfers, now = Date.now, log = () => {} }) {
    this.store = store
    this.config = config
    this.events = events
    this.approvals = approvals
    this.transfers = transfers
    this.now = now
    this.log = log
    this.pairings = new Map()
    this.lastPersist = new Map()
    this.onRevoke = null
  }

  _refresh(t) {
    if (t && !TERMINAL_PAIR.has(t.state) && this.now() >= t.expiresAt) {
      t.state = 'expired'
      t.tokenPlain = null
      if (t.timer) { clearTimeout(t.timer); t.timer = null }
    }
    return t
  }

  _getPairing(pairId) {
    if (typeof pairId !== 'string' || !PAIR_ID_RE.test(pairId)) throw new BoostError('pair/not_found', 'pairing not found')
    const t = this.pairings.get(pairId)
    if (!t) throw new BoostError('pair/not_found', 'pairing not found')
    return this._refresh(t)
  }

  createPairing({ hosts, allowEmptyHosts = false, notifyDesktop = false, initiatorDevice = null } = {}) {
    if (!Array.isArray(hosts) || (!allowEmptyHosts && hosts.length === 0)) {
      throw new BoostError('control/no_lan_address', 'no LAN address is available for pairing')
    }
    for (const t of this.pairings.values()) this._refresh(t)
    const open = [...this.pairings.values()].filter(t => !TERMINAL_PAIR.has(t.state))
    if (open.length >= this.config.maxPairingTickets) {
      const oldestAwaiting = open.filter(t => t.state === 'awaiting_scan').sort((a, b) => a.createdAt - b.createdAt)[0]
      if (!oldestAwaiting) throw new BoostError('control/rate_limited', 'too many active pairing tickets', undefined, { headers: { 'Retry-After': '10' } })
      oldestAwaiting.state = 'cancelled'
      oldestAwaiting.tokenPlain = null
      if (oldestAwaiting.timer) clearTimeout(oldestAwaiting.timer)
    }
    const now = this.now()
    const pairId = newPairId()
    const { token } = newPairTicket(pairId)
    const ticket = {
      pairId, token, state: 'awaiting_scan', createdAt: now,
      expiresAt: now + this.config.pairingTtlMs, sas: computeSas(pairId, token),
      device: null, tokenPlain: null, tokenId: null, timer: null,
      notifyDesktop, initiatorDevice, notifiedAt: notifyDesktop ? now : null,
    }
    ticket.timer = setTimeout(() => {
      const t = this.pairings.get(pairId)
      if (t && !TERMINAL_PAIR.has(t.state)) {
        t.state = 'expired'
        t.tokenPlain = null
      }
    }, this.config.pairingTtlMs)
    ticket.timer.unref?.()
    this.pairings.set(pairId, ticket)
    const hub = this.store.data.hub
    const payload = {
      v: 1, t: 'dsh.pair', dev: hub.deviceId, name: hub.name, id: pairId,
      hosts: [...hosts], exp: ticket.expiresAt, tok: token,
    }
    const qrPayload = JSON.stringify(payload)
    if (Buffer.byteLength(qrPayload, 'utf8') > 1024) throw new BoostError('server/internal', 'QR payload exceeds limit')
    let qrSvg
    try { qrSvg = makeQrSvg(qrPayload) } catch {}
    return {
      pairId, state: ticket.state, expiresAt: ticket.expiresAt, sas: ticket.sas,
      qrPayload, ...(qrSvg ? { qrSvg } : {}),
      // Explicit copies for the management page's "manual token + address"
      // and "LAN verification code" connection methods. Control-plane only.
      pairingToken: token, hosts: [...hosts], code: ticket.sas,
    }
  }

  /** LAN auth step for a pairing ticket. Missing/mismatched ticket -> 401 pair/invalid_ticket. */
  authenticatePairing(token) {
    const m = /^dshp1\.([A-Za-z0-9_-]{16})\./.exec(token)
    const t = m ? this.pairings.get(m[1]) : undefined
    if (!t || !sameToken(t.token, token)) {
      // Still perform the same constant-time compare on a dummy when absent.
      if (!t) sameToken(token, 'dshp1.AAAAAAAAAAAAAAAA.' + 'A'.repeat(96))
      throw new BoostError('pair/invalid_ticket', 'pairing ticket is invalid')
    }
    return t
  }

  _requirePairId(t, params) {
    if (!params || typeof params !== 'object' || Array.isArray(params) || params.pairId !== t.pairId) {
      throw new BoostError('pair/invalid_ticket', 'pairId does not match the pairing ticket')
    }
  }

  async pairRequest(t, params) {
    this._requirePairId(t, params)
    const device = validateDevice(params.device)
    this._refresh(t)
    switch (t.state) {
      case 'awaiting_scan': {
        // v1.1 direct connection: possessing the pairing ticket (via QR scan
        // or manual copy) authorizes the phone immediately. The permanent
        // token is still fetched only from pair/status, never from this reply.
        t.device = device
        // QR/manual direct connection: the desktop must pop the verification window.
        t.notifyDesktop = true
        t.notifiedAt = this.now()
        await this._issueToken(t)
        return { pairId: t.pairId, state: 'confirmed', expiresAt: t.expiresAt, sas: t.sas }
      }
      case 'pending_confirmation':
        if (t.device?.deviceId !== device.deviceId) throw new BoostError('pair/already_claimed', 'pairing ticket was already claimed')
        return { pairId: t.pairId, state: t.state, expiresAt: t.expiresAt, sas: t.sas }
      case 'confirmed':
        if (t.device?.deviceId !== device.deviceId) throw new BoostError('pair/already_claimed', 'pairing ticket was already claimed')
        return { pairId: t.pairId, state: 'confirmed', expiresAt: t.expiresAt, sas: t.sas }
      case 'completed': throw new BoostError('pair/already_completed', 'pairing was already completed')
      case 'rejected': throw new BoostError('pair/rejected', 'pairing was rejected')
      case 'cancelled': throw new BoostError('pair/cancelled', 'pairing was cancelled')
      default: throw new BoostError('pair/expired', 'pairing ticket expired')
    }
  }

  pairStatus(t, params) {
    this._requirePairId(t, params)
    this._refresh(t)
    const base = { pairId: t.pairId, state: t.state }
    if (t.state === 'awaiting_scan') return { ...base, expiresAt: t.expiresAt }
    if (t.state === 'pending_confirmation') {
      return { ...base, expiresAt: t.expiresAt, sas: t.sas, device: t.device ? publicDevice(t.device) : undefined }
    }
    if (t.state === 'confirmed') {
      const rec = this.store.data.devices.find(d => d.tokenId === t.tokenId)
      if (!rec || rec.revokedAt || rec.generation !== this.store.data.authGeneration) {
        t.state = 'cancelled'; t.tokenPlain = null
        return { pairId: t.pairId, state: 'cancelled' }
      }
      if (!t.tokenPlain) {
        // The ticket reached its TTL and was cleaned by the timer.
        return { pairId: t.pairId, state: 'expired' }
      }
      return {
        ...base, state: 'confirmed', expiresAt: t.expiresAt, sas: t.sas,
        token: t.tokenPlain, tokenId: t.tokenId,
        hub: { deviceId: this.store.data.hub.deviceId, name: this.store.data.hub.name },
        device: publicDevice(t.device),
      }
    }
    return base
  }

  pairAck(t, params) {
    this._requirePairId(t, params)
    if (typeof params.tokenId !== 'string' || !params.tokenId) {
      throw new BoostError('request/validation_failed', 'tokenId is required')
    }
    this._refresh(t)
    if (t.state === 'completed') return { pairId: t.pairId, state: 'completed' }
    if (t.state !== 'confirmed') throw new BoostError('pair/invalid_state', 'pairing is not confirmed')
    if (params.tokenId !== t.tokenId) throw new BoostError('pair/invalid_state', 'tokenId does not match issued token')
    t.state = 'completed'
    t.tokenPlain = null
    if (t.timer) { clearTimeout(t.timer); t.timer = null }
    return { pairId: t.pairId, state: 'completed' }
  }

  _codeResult(t) {
    return {
      pairId: t.pairId, state: 'confirmed', expiresAt: t.expiresAt, sas: t.sas,
      token: t.tokenPlain, tokenId: t.tokenId,
      hub: { deviceId: this.store.data.hub.deviceId, name: this.store.data.hub.name },
      device: publicDevice(t.device),
      // The same high-entropy pairing ticket lets the phone acknowledge and
      // clear the temporary token buffer after code-based discovery.
      pairingToken: t.token,
    }
  }

  /**
   * LAN discovery + 6-digit verification code connection (v1.1).
   * `verification` was authenticated from Authorization: Bearer dshv1.<hubId>.<code>.
   * Only an active pairing ticket explicitly created on the desktop can be claimed.
   */
  async pairByCode(verification, params) {
    if (!verification || verification.hubId !== this.store.data.hub.deviceId) {
      throw new BoostError('pair/invalid_code', 'verification code is invalid')
    }
    const device = validateDevice(params?.device)
    for (const t of this.pairings.values()) this._refresh(t)
    const candidates = [...this.pairings.values()].filter(t => t.sas === verification.code
      && (!t.initiatorDevice || t.initiatorDevice.deviceId === device.deviceId))
    const same = candidates.find(t => t.state === 'confirmed' && t.device?.deviceId === device.deviceId && t.tokenPlain)
    if (same) return this._codeResult(same)
    const claimed = candidates.find(t => t.state === 'confirmed' && t.device?.deviceId !== device.deviceId)
    if (claimed) throw new BoostError('pair/already_claimed', 'verification code belongs to another device')
    const t = candidates.filter(t => t.state === 'awaiting_scan').sort((a, b) => a.createdAt - b.createdAt)[0]
    if (!t) throw new BoostError('pair/invalid_code', 'verification code is invalid or expired')
    t.device = device
    await this._issueToken(t)
    return this._codeResult(t)
  }

  /**
   * Phone-initiated LAN discovery connection: the phone only knows hubId. The
   * desktop creates a ticket automatically and shows its verification code in
   * a global popup; the phone never receives the code over the network.
   */
  initiatePairing(initiation, params = {}) {
    if (!initiation || initiation.hubId !== this.store.data.hub.deviceId) {
      throw new BoostError('pair/invalid_code', 'pairing initiation target is invalid')
    }
    const device = validateDevice(params?.device)
    for (const t of this.pairings.values()) this._refresh(t)
    const existing = [...this.pairings.values()].find(t => t.notifyDesktop
      && t.initiatorDevice?.deviceId === device.deviceId
      && (t.state === 'awaiting_scan' || t.state === 'pending_confirmation'))
    if (existing) return { pairId: existing.pairId, state: 'awaiting_code', expiresAt: existing.expiresAt }
    const hosts = this.lanHosts ? this.lanHosts() : []
    const created = this.createPairing({ hosts, allowEmptyHosts: true, notifyDesktop: true, initiatorDevice: device })
    return { pairId: created.pairId, state: 'awaiting_code', expiresAt: created.expiresAt }
  }

  /** Active desktop popup payload: active phone-initiated tickets or direct connections awaiting/confirmed. */
  pairingAlert() {
    for (const t of this.pairings.values()) this._refresh(t)
    const active = [...this.pairings.values()]
      .filter(t => t.notifyDesktop && (t.state === 'awaiting_scan' || t.state === 'pending_confirmation' || t.state === 'confirmed'))
      .sort((a, b) => b.createdAt - a.createdAt)
    const t = active[0]
    if (!t) return null
    const device = t.device || t.initiatorDevice
    return {
      pairId: t.pairId, state: t.state, code: t.sas, sas: t.sas, expiresAt: t.expiresAt,
      ...(device ? { device: publicDevice(device) } : {}),
      notifiedAt: t.notifiedAt || t.createdAt,
    }
  }

  controlPairing(pairId) {
    const t = this._getPairing(pairId)
    const out = { pairId: t.pairId, state: t.state, expiresAt: t.expiresAt, canConfirm: t.state === 'pending_confirmation' }
    if (t.state === 'pending_confirmation' || t.state === 'confirmed') {
      out.sas = t.sas
      if (t.device) out.device = publicDevice(t.device)
    }
    if (t.tokenId && t.state === 'confirmed') out.tokenId = t.tokenId
    if (t.state === 'awaiting_scan' || t.state === 'pending_confirmation') {
      out.pairingToken = t.token
      out.code = t.sas
      out.hosts = this.lanHosts ? this.lanHosts() : []
    }
    return out
  }

  /** Issue a fresh permanent token record for a claimed ticket and enter `confirmed`. */
  async _issueToken(t) {
    if (t.state === 'confirmed' && t.tokenPlain) return { token: t.tokenPlain, tokenId: t.tokenId }
    await this.revokeDevice(t.device.deviceId, { exceptPairId: t.pairId, allowMissing: true })
    const now = this.now()
    const { token, tokenId, tokenHash } = newPermanentToken()
    const record = {
      deviceId: t.device.deviceId, tokenId, tokenHash, name: t.device.name, platform: t.device.platform,
      ...(t.device.model !== undefined ? { model: t.device.model } : {}), appVersion: t.device.appVersion,
      pairedAt: now, lastSeenAt: now, revokedAt: null, generation: this.store.data.authGeneration,
    }
    this.store.data.devices.push(record)
    await this.store.save()
    t.tokenPlain = token
    t.tokenId = tokenId
    t.state = 'confirmed'
    this.lastPersist.set(tokenId, now)
    return { token, tokenId }
  }

  async confirmPairing(pairId, body) {
    const t = this._getPairing(pairId)
    if (typeof body?.deviceId !== 'string' || typeof body?.sas !== 'string') {
      throw new BoostError('request/validation_failed', 'deviceId and sas are required')
    }
    this._refresh(t)
    if (t.state === 'expired') throw new BoostError('pair/expired', 'pairing ticket expired')
    if (t.state === 'confirmed') {
      if (t.device?.deviceId !== body.deviceId || t.sas !== body.sas) {
        throw new BoostError('pair/invalid_state', 'confirmation does not match the active pairing', { reason: 'sas_mismatch' })
      }
      const rec = this.store.data.devices.find(d => d.tokenId === t.tokenId)
      if (!rec || rec.revokedAt) throw new BoostError('pair/invalid_state', 'paired device was revoked')
      return { pairId: t.pairId, state: 'confirmed', device: publicDevice(t.device), tokenId: t.tokenId }
    }
    if (t.state !== 'pending_confirmation') throw new BoostError('pair/invalid_state', 'pairing cannot be confirmed in its current state')
    if (t.device?.deviceId !== body.deviceId) {
      throw new BoostError('pair/invalid_state', 'device does not match the pending pairing', { reason: 'device_mismatch' })
    }
    if (t.sas !== body.sas) {
      throw new BoostError('pair/invalid_state', 'verification code does not match', { reason: 'sas_mismatch' })
    }
    const { tokenId } = await this._issueToken(t)
    return { pairId: t.pairId, state: 'confirmed', device: publicDevice(t.device), tokenId }
  }

  rejectPairing(pairId, body = {}) {
    const t = this._getPairing(pairId)
    this._refresh(t)
    if (t.state === 'awaiting_scan' || t.state === 'pending_confirmation') {
      if (body?.deviceId !== undefined && t.device && body.deviceId !== t.device.deviceId) {
        throw new BoostError('pair/invalid_state', 'device does not match the pending pairing')
      }
      t.state = 'rejected'; t.device = null; t.tokenPlain = null
      if (t.timer) { clearTimeout(t.timer); t.timer = null }
      return { pairId: t.pairId, state: 'rejected' }
    }
    if (t.state === 'expired') throw new BoostError('pair/expired', 'pairing ticket expired')
    throw new BoostError('pair/invalid_state', 'pairing cannot be rejected in its current state')
  }

  cancelPairing(pairId) {
    const t = this._getPairing(pairId)
    this._refresh(t)
    if (t.state === 'cancelled' || t.state === 'rejected') return { pairId: t.pairId, state: t.state }
    if (t.state === 'awaiting_scan' || t.state === 'pending_confirmation') {
      t.state = 'cancelled'; t.device = null; t.tokenPlain = null
      if (t.timer) { clearTimeout(t.timer); t.timer = null }
      return { pairId: t.pairId, state: 'cancelled' }
    }
    if (t.state === 'expired') throw new BoostError('pair/expired', 'pairing ticket expired')
    throw new BoostError('pair/invalid_state', 'pairing cannot be cancelled in its current state')
  }

  authenticatePermanent(token) {
    const m = /^dsh1\.([A-Za-z0-9_-]{12})\./.exec(token)
    const tokenId = m ? m[1] : ''
    const rec = tokenId ? this.store.data.devices.find(d => d.tokenId === tokenId) : undefined
    const suppliedHash = hashToken(token)
    const expected = rec?.tokenHash ?? '0'.repeat(64)
    const ok = sameToken(suppliedHash, expected)
    if (!rec || !ok || rec.revokedAt || rec.generation !== this.store.data.authGeneration) {
      throw new BoostError('auth/invalid_token', 'device token is invalid')
    }
    this.touch(rec)
    return rec
  }

  touch(rec) {
    const now = this.now()
    rec.lastSeenAt = now
    const last = this.lastPersist.get(rec.tokenId) ?? 0
    if (now - last >= 30_000) {
      this.lastPersist.set(rec.tokenId, now)
      void this.store.save().catch(() => {})
    }
  }

  listDevices(_includeRevoked = false) {
    // v1.2: only currently successful pairings are kept; revoked history is discarded.
    const list = this.store.data.devices
      .filter(d => !d.revokedAt)
      .map(d => ({
        deviceId: d.deviceId, tokenId: d.tokenId, name: d.name, platform: d.platform,
        ...(d.model !== undefined ? { model: d.model } : {}), appVersion: d.appVersion,
        pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt,
        connected: this.events.connectedToken(d.tokenId), revokedAt: d.revokedAt ?? null,
      }))
    list.sort((a, b) => b.pairedAt - a.pairedAt)
    return list
  }

  async revokeDevice(deviceId, { exceptPairId = null, allowMissing = false, reason = 'device_revoked' } = {}) {
    if (typeof deviceId !== 'string' || !deviceId) throw new BoostError('request/validation_failed', 'deviceId is required')
    const all = this.store.data.devices.filter(d => d.deviceId === deviceId)
    const active = all.filter(d => !d.revokedAt)
    if (active.length === 0) {
      if (allowMissing) return null
      if (all.length === 0) throw new BoostError('device/not_found', 'device not found')
      this.store.data.devices = this.store.data.devices.filter(d => d.deviceId !== deviceId)
      await this.store.save()
      return { deviceId, revoked: true, revokedAt: all.reduce((m, d) => Math.max(m, d.revokedAt ?? 0), 0) }
    }
    const now = this.now()
    // Remove matching records completely instead of keeping history tombstones.
    this.store.data.devices = this.store.data.devices.filter(d => d.deviceId !== deviceId)
    for (const t of this.pairings.values()) {
      if (t.pairId === exceptPairId) continue
      if ((t.state === 'confirmed' || t.state === 'pending_confirmation' || t.state === 'awaiting_scan')
        && t.device?.deviceId === deviceId) {
        t.state = 'cancelled'; t.tokenPlain = null
        if (t.timer) { clearTimeout(t.timer); t.timer = null }
      }
    }
    await this.store.save()
    this.approvals.revokeDevice(deviceId)
    this.transfers.revokeDevice(deviceId)
    this.events.closeDevice(deviceId, reason)
    try { this.onRevoke?.(deviceId) } catch {}
    void this.store.save().catch(() => {})
    return { deviceId, revoked: true, revokedAt: now }
  }

  async revokeAll() {
    const active = this.store.data.devices.filter(d => !d.revokedAt)
    const deviceIds = [...new Set(active.map(d => d.deviceId))]
    const now = this.now()
    this.store.data.devices = []
    const activeIds = new Set(deviceIds)
    for (const t of this.pairings.values()) {
      if ((t.state === 'confirmed' || t.state === 'pending_confirmation')
        && t.device && activeIds.has(t.device.deviceId)) {
        t.state = 'cancelled'; t.tokenPlain = null
        if (t.timer) { clearTimeout(t.timer); t.timer = null }
      }
    }
    this.store.data.authGeneration += 1
    await this.store.save()
    for (const deviceId of deviceIds) {
      this.approvals.revokeDevice(deviceId)
      this.transfers.revokeDevice(deviceId)
      this.events.closeDevice(deviceId, 'all_revoked')
      try { this.onRevoke?.(deviceId) } catch {}
    }
    void this.store.save().catch(() => {})
    return { revokedCount: active.length, revokedAt: now }
  }

  stop() {
    for (const t of this.pairings.values()) {
      if (t.timer) clearTimeout(t.timer)
      t.tokenPlain = null
    }
  }
}
