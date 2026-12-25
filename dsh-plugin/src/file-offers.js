import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { BoostError } from './errors.js'
import { UUID_RE } from './auth.js'

const OFFER_TTL_MS = 10 * 60_000

/** Validate a sender-supplied relative directory; never allow traversal. */
function cleanRelativeDir(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const raw = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!raw) return ''
  const parts = raw.split('/').filter(p => p && p !== '.')
  if (parts.some(p => p === '..' || p.includes('\0') || /^[A-Za-z]:$/.test(p))) return ''
  return parts.slice(0, 16).map(p => p.slice(0, 128)).join('/')
}

function cleanFileName(value) {
  const base = path.basename(String(value ?? '').replace(/\\/g, '/')).trim()
  const safe = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 240)
  return safe && safe !== '.' && safe !== '..' ? safe : 'file'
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
  constructor({ store, workspaces, transfers, config, downloadsRootId, now = Date.now, log = () => {} }) {
    this.store = store
    this.ws = workspaces
    this.transfers = transfers
    this.config = config
    this.downloadsRootId = downloadsRootId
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

  async offerFromPc(params = {}) {
    if (typeof params.rootId !== 'string' || typeof params.path !== 'string' || !params.path) {
      throw new BoostError('request/validation_failed', 'rootId and path are required')
    }
    if (this.ws.get(params.rootId).rootId === this.downloadsRootId) throw new BoostError('workspace/path_forbidden', 'cannot send the hidden downloads root')
    const target = await this.ws.readTarget(this.ws.get(params.rootId), params.path)
    let st
    try { st = await fsp.stat(target.real) } catch { throw new BoostError('workspace/path_not_found', 'path not found') }
    if (!st.isFile()) throw new BoostError('workspace/is_directory', 'only regular files can be sent')
    const device = this.activeDevices()[0]
    if (!device) throw new BoostError('pair/not_found', 'no paired phone is available')
    const now = this.now()
    const offerId = 'off_' + crypto.randomUUID().replace(/-/g, '')
    const dir = path.posix.dirname(params.path)
    const rec = {
      offerId, direction: 'to_phone', targetDeviceId: device.deviceId, fromDeviceName: '电脑',
      sourceRootId: params.rootId, sourcePath: params.path, name: cleanFileName(params.path.split('/').at(-1)),
      size: Number(st.size), relativeDir: dir === '.' ? '' : cleanRelativeDir(dir),
      state: 'pending', createdAt: now, expiresAt: now + OFFER_TTL_MS,
    }
    this.offers()[offerId] = rec
    await this._save()
    return { offer: this.publicOffer(rec) }
  }

  async _expire(rec) {
    if ((rec.state === 'pending' || rec.state === 'accepted') && this.now() >= rec.expiresAt) {
      rec.state = 'expired'
      await this._save()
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
    return { offer: this.publicOffer(rec), upload: { rootId: rec.rootId, path: rec.path, conflictPolicy: 'rename' } }
  }

  async rejectPc(params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_pc') throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending') { rec.state = 'rejected'; await this._save() }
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
    await this._save()
    return { offer: this.publicOffer(rec), download: ticket }
  }

  async rejectPhone(deviceId, params = {}) {
    const rec = this.offers()[params.offerId]
    if (!rec || rec.direction !== 'to_phone' || rec.targetDeviceId !== deviceId) throw new BoostError('file/offer_not_found', 'file offer not found')
    if (rec.state === 'pending') { rec.state = 'rejected'; await this._save() }
    return { offer: this.publicOffer(rec) }
  }

  async cleanupExpired() {
    let changed = false
    for (const rec of Object.values(this.offers())) {
      if ((rec.state === 'pending' || rec.state === 'accepted') && this.now() >= rec.expiresAt) {
        rec.state = 'expired'; changed = true
      }
    }
    if (changed) await this._save()
  }

  revokeDevice(deviceId) {
    for (const rec of Object.values(this.offers())) {
      if (rec.state === 'pending' && (rec.ownerDeviceId === deviceId || rec.targetDeviceId === deviceId)) rec.state = 'cancelled'
    }
  }
}
