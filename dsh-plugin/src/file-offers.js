import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { BoostError } from './errors.js'
import { UUID_RE } from './auth.js'

const OFFER_TTL_MS = 10 * 60_000
/** Unreferenced outbox staging directories (aborted uploads) are swept after this age. */
const OUTBOX_ORPHAN_MS = 6 * 60 * 60_000
const STAGING_ID_RE = /^[0-9a-f]{32}$/
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** Validate a sender-supplied relative directory; never allow traversal. */
function cleanRelativeDir(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const raw = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!raw) return ''
  const parts = raw.split('/').filter(p => p && p !== '.')
  if (parts.some(p => p === '..' || p.includes('\0') || /^[A-Za-z]:$/.test(p))) return ''
  return parts.slice(0, 16).map(p => p.slice(0, 128)).join('/')
}

/** Keep an extension while capping a display/staging segment at a safe UTF-8 length. */
function truncateUtf8(name, maxBytes) {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
  const stem = name.slice(0, name.length - ext.length)
  let out = ''
  let bytes = 0
  const budget = maxBytes - Buffer.byteLength(ext, 'utf8')
  for (const ch of stem) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (bytes + n > budget) break
    out += ch
    bytes += n
  }
  return out + ext
}

function cleanFileName(value) {
  const base = path.basename(String(value ?? '').replace(/\\/g, '/')).trim()
  let safe = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  safe = truncateUtf8(safe, 200).replace(/[. ]+$/g, '')
  if (!safe || safe === '.' || safe === '..') return 'file'
  // Windows device names cannot be used as a wire path segment on this host.
  if (RESERVED_NAME_RE.test(safe)) safe = '_' + safe
  return safe
}

function formatBytes(n) {
  const v = Number(n) || 0
  if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB'
  if (v >= 1048576) return (v / 1048576).toFixed(2) + ' MB'
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'
  return v + ' B'
}

function uniquePath(dir, name) {
  let candidate = path.join(dir, name)
  if (!fs.existsSync(candidate)) return { target: candidate, fileName: name }
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 1; n < 10_000; n++) {
    const next = `${stem} (${n})${ext}`
    candidate = path.join(dir, next)
    if (!fs.existsSync(candidate)) return { target: candidate, fileName: next }
  }
  throw new BoostError('workspace/already_exists', 'unable to pick a unique target name')
}

/**
 * Direct phone <-> PC file offers with explicit receiver consent.
 * PC -> phone reuses the resumable workspace download ticket after acceptance.
 * Phone -> PC accepts into a hidden Downloads workspace root and then reuses
 * the resumable workspace.upload session targeting that root.
 */
export class FileOffers {
  constructor({ store, workspaces, transfers, config, downloadsRootId, outboxDir, outboxRootId, notify = () => {}, windowPin = null, desktopToast = () => {}, now = Date.now, log = () => {} }) {
    this.notify = notify
    this.windowPin = windowPin
    this.desktopToast = desktopToast
    this.store = store
    this.ws = workspaces
    this.transfers = transfers
    this.config = config
    this.downloadsRootId = downloadsRootId
    // Hidden root holding bytes uploaded from the desktop web UI (file picker /
    // drag-and-drop). These never come from a user-configured workspace root.
    this.outboxDir = typeof outboxDir === 'string' ? outboxDir : null
    this.outboxRootId = typeof outboxRootId === 'string' ? outboxRootId : null
    this.now = now
    this.log = log
  }

  offers() {
    if (!this.store.data.fileOffers || typeof this.store.data.fileOffers !== 'object') this.store.data.fileOffers = {}
    return this.store.data.fileOffers
  }

  activeDevices() {
    return this.store.data.devices.filter(d => !d.revokedAt && d.generation === this.store.data.authGeneration)
  }

  /**
   * Show & pin the DSH window while a phone -> PC offer waits for an answer;
   * release the topmost state once every pending request is resolved.
   */
  syncWindowPin() {
    if (typeof this.windowPin !== 'function') return
    try {
      const pending = Object.values(this.offers()).some(o =>
        o.direction === 'to_pc' && o.state === 'pending' && this.now() < o.expiresAt)
      this.windowPin(pending ? 'show' : 'release')
    } catch {}
  }

  publicOffer(rec) {
    const out = {
      offerId: rec.offerId, direction: rec.direction, name: rec.name, size: rec.size,
      relativeDir: rec.relativeDir ?? '', state: rec.state, createdAt: rec.createdAt, expiresAt: rec.expiresAt,
    }
    if (rec.direction === 'to_pc') {
      out.fromDeviceName = rec.fromDeviceName ?? '手机'
    } else {
      out.fromDeviceName = rec.fromDeviceName ?? '电脑'
    }
    if (rec.state === 'accepted' && rec.direction === 'to_pc' && rec.rootId && rec.path) {
      out.upload = { rootId: rec.rootId, path: rec.path, conflictPolicy: 'rename' }
    }
    return out
  }

  async _save() { await this.store.save() }

  async offerFromPhone(deviceId, params = {}) {
    if (typeof params.clientOfferId !== 'string' || !UUID_RE.test(params.clientOfferId)) {
      throw new BoostError('request/validation_failed', 'clientOfferId must be a lowercase UUID')
    }
    if (params.direction !== undefined && params.direction !== 'to_pc') throw new BoostError('request/validation_failed', 'phone offers must be to_pc')
    if (!Number.isSafeInteger(params.size) || params.size < 0 || params.size > this.config.maxUploadBytes) {
      throw new BoostError('request/validation_failed', 'size is invalid or too large')
    }
    const name = cleanFileName(params.name)
    const relativeDir = cleanRelativeDir(params.relativeDir)
    const existing = Object.values(this.offers()).find(o => o.ownerDeviceId === deviceId && o.clientOfferId === params.clientOfferId)
    if (existing) {
      if (existing.name !== name || existing.size !== params.size || (existing.relativeDir ?? '') !== relativeDir) {
        throw new BoostError('request/idempotency_conflict', 'clientOfferId reused with different parameters')
      }
      return { offer: this.publicOffer(existing) }
    }
    const device = this.activeDevices().find(d => d.deviceId === deviceId)
    if (!device) throw new BoostError('auth/invalid_token', 'device is not active')
    const now = this.now()
    const offerId = 'off_' + crypto.randomUUID().replace(/-/g, '')
    const rec = {
      offerId, clientOfferId: params.clientOfferId, direction: 'to_pc', ownerDeviceId: deviceId,
      fromDeviceName: device.name || '手机', name, size: params.size, relativeDir,
      state: 'pending', createdAt: now, expiresAt: now + OFFER_TTL_MS,
    }
    this.offers()[offerId] = rec
    await this._save()
    try {
      this.notify({ kind: 'file', title: '手机想发送文件到电脑', body: name + ' · ' + formatBytes(params.size) })
    } catch {}
    try {
      this.desktopToast('手机想发送文件到电脑', name + ' · ' + formatBytes(params.size) + '\n在 DSH 窗口中点击「接收」或「拒绝」')
    } catch {}
    this.syncWindowPin()
    return { offer: this.publicOffer(rec) }
  }

  async offerStatus(deviceId, params = {}) {
    if (typeof params.offerId !== 'string' || !params.offerId) throw new BoostError('request/validation_failed', 'offerId is required')
    const rec = this.offers()[params.offerId]
    if (!rec || rec.ownerDeviceId !== deviceId) throw new BoostError('file/offer_not_found', 'file offer not found')
    await this._expire(rec)
    return { offer: this.publicOffer(rec) }
  }

  async cancelOffer(deviceId, params = {}) {
    if (typeof params.offerId !== 'string' || !params.offerId) throw new BoostError('request/validation_failed', 'offerId is required')
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_pc' || rec.ownerDeviceId !== deviceId) throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending' || rec.state === 'accepted') {
      rec.state = 'cancelled'
      await this._save()
      this.syncWindowPin()
    }
    return { offer: this.publicOffer(rec) }
  }

  async listForPhone(deviceId, params = {}) {
    const now = this.now()
    const all = Object.values(this.offers()).filter(o => o.ownerDeviceId === deviceId || o.targetDeviceId === deviceId)
    for (const rec of all) await this._expire(rec)
    const incoming = all.filter(o => o.direction === 'to_phone' && o.targetDeviceId === deviceId && o.state === 'pending')
    const outgoing = all.filter(o => o.direction === 'to_pc' && o.ownerDeviceId === deviceId && (o.state === 'pending' || o.state === 'accepted'))
    const pending = all.filter(o => o.ownerDeviceId === deviceId && o.direction === 'to_pc' && o.state === 'pending')
    return {
      incoming: incoming.sort((a, b) => b.createdAt - a.createdAt).map(o => this.publicOffer(o)),
      outgoing: outgoing.sort((a, b) => b.createdAt - a.createdAt).map(o => this.publicOffer(o)),
      pendingOutgoing: pending.map(o => this.publicOffer(o)),
    }
  }

  /** PC -> phone offers must name the target phone explicitly. */
  _targetDevice(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId) {
      throw new BoostError('request/validation_failed', 'deviceId is required: choose the phone to send to')
    }
    const device = this.activeDevices().find(d => d.deviceId === deviceId)
    if (!device) throw new BoostError('device/not_found', 'the selected phone is not paired or was revoked')
    return device
  }

  async _newToPhoneOffer({ sourceRootId, sourcePath, name, size, relativeDir, device }) {
    const now = this.now()
    const offerId = 'off_' + crypto.randomUUID().replace(/-/g, '')
    const rec = {
      offerId, direction: 'to_phone', targetDeviceId: device.deviceId, fromDeviceName: '电脑',
      sourceRootId, sourcePath, name, size, relativeDir,
      state: 'pending', createdAt: now, expiresAt: now + OFFER_TTL_MS,
    }
    this.offers()[offerId] = rec
    await this._save()
    try {
      this.notify({
        kind: 'file', title: '电脑想发送文件', body: name + ' · ' + formatBytes(size),
        sessionId: '', deviceId: device.deviceId,
      })
    } catch {}
    return { offer: this.publicOffer(rec) }
  }

  async offerFromPc(params = {}) {
    if (typeof params.rootId !== 'string' || typeof params.path !== 'string' || !params.path) {
      throw new BoostError('request/validation_failed', 'rootId and path are required')
    }
    const root = this.ws.get(params.rootId)
    if (root.rootId === this.downloadsRootId || root.rootId === this.outboxRootId) {
      throw new BoostError('workspace/path_forbidden', 'cannot send a hidden workspace root')
    }
    const target = await this.ws.readTarget(root, params.path)
    let st
    try { st = await fsp.stat(target.real) } catch { throw new BoostError('workspace/path_not_found', 'path not found') }
    if (!st.isFile()) throw new BoostError('workspace/is_directory', 'only regular files can be sent')
    const device = this._targetDevice(params.deviceId)
    const dir = path.posix.dirname(params.path)
    return await this._newToPhoneOffer({
      sourceRootId: params.rootId, sourcePath: params.path,
      name: cleanFileName(params.path.split('/').at(-1)), size: Number(st.size),
      relativeDir: dir === '.' ? '' : cleanRelativeDir(dir), device,
    })
  }

  /**
   * Stage a file uploaded from the desktop web UI (file picker or drag-and-drop)
   * into the private outbox root and immediately queue a PC -> phone offer.
   * The request stream is written straight to disk; no whole-file buffer is kept.
   */
  async offerFromBrowserStream(rawName, stream, { contentLength, deviceId } = {}) {
    if (typeof rawName !== 'string' || !rawName.trim() || rawName.length > 1024) {
      throw new BoostError('request/validation_failed', 'name is required')
    }
    if (!this.outboxDir || !this.outboxRootId || !this.ws.byId.has(this.outboxRootId)) {
      throw new BoostError('server/internal', 'file staging is unavailable')
    }
    const max = this.config.maxUploadBytes
    if (!(max > 0)) throw new BoostError('request/too_large', 'file uploads are disabled')
    const declared = Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : null
    if (declared !== null && declared > max) throw new BoostError('request/too_large', 'file exceeds upload limit')
    const device = this._targetDevice(deviceId)
    const name = cleanFileName(rawName)
    const stagingId = crypto.randomUUID().replace(/-/g, '')
    const dir = path.join(this.outboxDir, stagingId)
    const target = path.join(dir, name)
    let fh = null
    let size = 0
    await fsp.mkdir(dir, { recursive: true })
    try {
      fh = await fsp.open(target, 'wx', 0o600)
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buf.length
        if (size > max) throw new BoostError('request/too_large', 'file exceeds upload limit')
        let off = 0
        while (off < buf.length) {
          const { bytesWritten } = await fh.write(buf, off, buf.length - off)
          if (!(bytesWritten > 0)) throw new Error('short write')
          off += bytesWritten
        }
      }
      if (declared !== null && size !== declared) {
        throw new BoostError('request/validation_failed', 'upload size does not match Content-Length')
      }
      await fh.close()
      fh = null
    } catch (e) {
      if (fh) await fh.close().catch(() => {})
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      if (e instanceof BoostError) throw e
      if (e?.code === 'ENOSPC') throw new BoostError('server/internal', 'storage is full')
      throw new BoostError('request/malformed', 'upload was interrupted')
    }
    try {
      return await this._newToPhoneOffer({
        sourceRootId: this.outboxRootId, sourcePath: `${stagingId}/${name}`,
        name, size, relativeDir: '', device,
      })
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      throw e
    }
  }

  /** Recent PC -> phone offers for the desktop floating window (never exposes host paths). */
  outgoingPcOffers(limit = 24) {
    const now = this.now()
    return Object.values(this.offers())
      .filter(o => o.direction === 'to_phone')
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(o => {
        const publicRec = this.publicOffer(
          o.state === 'pending' && now >= o.expiresAt ? { ...o, state: 'expired' } : o,
        )
        const out = { ...publicRec, targetDeviceId: o.targetDeviceId }
        if (o.state === 'accepted' && o.ticketId) {
          const transfer = this.transfers.getDownloadProgress(o.ticketId)
          if (transfer) out.transfer = transfer
        }
        return out
      })
  }

  /** Phone -> PC transfers that were accepted and are being received (for the desktop window). */
  activeReceives(limit = 8) {
    const now = this.now()
    const out = []
    for (const rec of Object.values(this.offers())) {
      if (rec.direction !== 'to_pc' || rec.state !== 'accepted' || !rec.rootId || !rec.path) continue
      const upload = Object.values(this.store.data.uploads)
        .filter(u => u.rootId === rec.rootId && u.path === rec.path)
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
      if (!upload) continue
      const doneAt = upload.completedAt ?? upload.updatedAt ?? 0
      if (upload.state === 'completed' && now - doneAt > 120_000) continue
      if (upload.state === 'expired' || upload.state === 'cancelled') continue
      const progress = this.transfers.getUploadProgress(upload.transferId)
      if (!progress) continue
      out.push({
        offerId: rec.offerId, direction: 'to_pc', name: rec.name,
        fromDeviceName: rec.fromDeviceName ?? '手机', ...progress,
      })
    }
    return out.sort((a, b) => a.percent - b.percent).slice(0, limit)
  }

  /** Remove the private staging directory that belongs to this staged offer. */
  async _dropStaged(rec) {
    if (!this.outboxRootId || !this.outboxDir || rec.sourceRootId !== this.outboxRootId) return
    const stagingId = String(rec.sourcePath ?? '').split('/')[0]
    if (!STAGING_ID_RE.test(stagingId)) return
    await fsp.rm(path.join(this.outboxDir, stagingId), { recursive: true, force: true }).catch(() => {})
  }

  /** Age-based sweep for staging directories no longer referenced by a live offer. */
  async _sweepOutbox() {
    if (!this.outboxDir) return
    let names = []
    try { names = await fsp.readdir(this.outboxDir) } catch { return }
    const now = this.now()
    const keep = new Set()
    const known = new Set()
    for (const rec of Object.values(this.offers())) {
      if (rec.sourceRootId !== this.outboxRootId) continue
      const stagingId = String(rec.sourcePath ?? '').split('/')[0]
      if (!STAGING_ID_RE.test(stagingId)) continue
      known.add(stagingId)
      if (this._keepStaged(rec, now)) keep.add(stagingId)
    }
    const cutoff = now - OUTBOX_ORPHAN_MS
    for (const name of names) {
      if (!STAGING_ID_RE.test(name) || keep.has(name)) continue
      // Never touch anything we did not create as a staging directory.
      const full = path.join(this.outboxDir, name)
      try {
        const st = await fsp.stat(full)
        if (!st.isDirectory()) continue
        // Referenced by an offer that no longer needs it: remove now. Anything
        // else is an aborted/abandoned upload: only remove once it is old.
        if (known.has(name) || st.mtimeMs <= cutoff) await fsp.rm(full, { recursive: true, force: true })
      } catch {}
    }
  }

  /** Whether this staged offer still needs its outbox bytes. */
  _keepStaged(rec, now = this.now()) {
    if (!this.outboxRootId || rec.sourceRootId !== this.outboxRootId) return false
    if (rec.state === 'pending') return true
    return Number.isFinite(rec.stagedUntil) && now < rec.stagedUntil
  }

  async _expire(rec) {
    const now = this.now()
    // An accepted to-phone offer stays accepted: its download ticket has its
    // own TTL, and for staged uploads the bytes are retained until that TTL.
    if (rec.state === 'pending' && now >= rec.expiresAt
      || rec.state === 'accepted' && rec.direction !== 'to_phone' && now >= rec.expiresAt) {
      rec.state = 'expired'
      await this._save()
      if (!this._keepStaged(rec, now)) await this._dropStaged(rec)
      if (rec.direction === 'to_pc') this.syncWindowPin()
      return true
    }
    return false
  }

  pcPendingOffer() {
    const pending = Object.values(this.offers())
      .filter(o => o.direction === 'to_pc' && o.state === 'pending' && this.now() < o.expiresAt)
      .sort((a, b) => a.createdAt - b.createdAt)
    return pending.length ? this.publicOffer(pending[0]) : null
  }

  async acceptPc(params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_pc') throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state !== 'pending') throw new BoostError('file/offer_not_pending', 'file offer is no longer pending')
    if (this.now() >= rec.expiresAt) { rec.state = 'expired'; await this._save(); throw new BoostError('file/offer_expired', 'file offer expired') }
    const root = this.ws.get(this.downloadsRootId)
    const keepDirectory = params.keepDirectory === true
    const dirParts = keepDirectory && rec.relativeDir ? rec.relativeDir.split('/').filter(Boolean) : []
    const parentDir = path.join(root.rootReal, ...dirParts)
    await fsp.mkdir(parentDir, { recursive: true })
    const { fileName } = uniquePath(parentDir, rec.name)
    rec.state = 'accepted'
    rec.rootId = this.downloadsRootId
    rec.path = [...dirParts, fileName].join('/')
    rec.keepDirectory = keepDirectory
    await this._save()
    this.syncWindowPin()
    return { offer: this.publicOffer(rec), upload: { rootId: rec.rootId, path: rec.path, conflictPolicy: 'rename' } }
  }

  async rejectPc(params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_pc') throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending') { rec.state = 'rejected'; await this._save(); this.syncWindowPin() }
    return { offer: this.publicOffer(rec) }
  }

  /** Desktop-side cancel for a pending PC -> phone request (floating window "×"). */
  async cancelFromPc(params = {}) {
    if (typeof params.offerId !== 'string' || !params.offerId) throw new BoostError('request/validation_failed', 'offerId is required')
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_phone') throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending') {
      rec.state = 'cancelled'
      await this._save()
      await this._dropStaged(rec)
    }
    return { offer: this.publicOffer(rec) }
  }

  async acceptPhone(deviceId, params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_phone' || rec.targetDeviceId !== deviceId) throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state !== 'pending') throw new BoostError('file/offer_not_pending', 'file offer is no longer pending')
    if (this.now() >= rec.expiresAt) { rec.state = 'expired'; await this._save(); throw new BoostError('file/offer_expired', 'file offer expired') }
    const ticket = await this.transfers.createDownload({ rootId: rec.sourceRootId, path: rec.sourcePath }, deviceId)
    rec.state = 'accepted'
    rec.ticketId = ticket.transferId
    // Uploaded-from-browser bytes are only staged copies: keep them for as long
    // as the phone's download ticket can still be used, then sweep them.
    if (this.outboxRootId && rec.sourceRootId === this.outboxRootId) {
      rec.stagedUntil = this.now() + this.config.downloadTicketTtlMs + 60_000
    }
    await this._save()
    return { offer: this.publicOffer(rec), download: ticket }
  }

  async rejectPhone(deviceId, params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_phone' || rec.targetDeviceId !== deviceId) throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending') { rec.state = 'rejected'; await this._save(); await this._dropStaged(rec) }
    return { offer: this.publicOffer(rec) }
  }

  async cleanupExpired() {
    const now = this.now()
    let changed = false
    const expired = []
    for (const rec of Object.values(this.offers())) {
      if (rec.state === 'pending' && now >= rec.expiresAt
        || rec.state === 'accepted' && rec.direction !== 'to_phone' && now >= rec.expiresAt) {
        rec.state = 'expired'; changed = true; expired.push(rec)
      }
    }
    if (changed) await this._save()
    for (const rec of expired) if (!this._keepStaged(rec, now)) await this._dropStaged(rec)
    if (expired.some(rec => rec.direction === 'to_pc')) this.syncWindowPin()
    await this._sweepOutbox()
  }

  revokeDevice(deviceId) {
    for (const rec of Object.values(this.offers())) {
      if (rec.state === 'pending' && (rec.ownerDeviceId === deviceId || rec.targetDeviceId === deviceId)) {
        rec.state = 'cancelled'
        void this._dropStaged(rec)
      }
    }
    this.syncWindowPin()
  }
}
