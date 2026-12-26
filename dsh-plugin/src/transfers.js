import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { BoostError } from './errors.js'
import {
  UUID_RE, newTransferId, TRANSFER_ID_RE,
} from './auth.js'
import { etagFromStats, lstatBig, statBig } from './paths.js'

const HASH_RE = /^[0-9a-f]{64}$/

async function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const fh = await fsp.open(file, 'r')
  try {
    for await (const chunk of fh.createReadStream({ autoClose: false })) hash.update(chunk)
  } finally {
    await fh.close().catch(() => {})
  }
  return hash.digest('hex')
}

function sameStable(a, b) {
  return a && b && a.size === b.size && a.etag === b.etag
}

export class Transfers {
  constructor({ store, workspaces, config, now = Date.now }) {
    this.store = store
    this.ws = workspaces
    this.config = config
    this.now = now
    this.tickets = new Map()
    this.mutex = { tails: new Map() }
    // Live throughput samples for the desktop transfer window. Keys are
    // transfer ids; values never leave this process except as rate snapshots.
    this.dlState = new Map()
    this.ulState = new Map()
  }

  _noteProgress(state, id, bytes, extra = {}) {
    const now = this.now()
    let p = state.get(id)
    if (!p || p.reset) {
      state.set(id, p = { bytes: 0, samples: [], ...extra })
    } else Object.assign(p, extra)
    if (bytes > p.bytes) p.bytes = bytes
    p.samples.push({ t: now, b: p.bytes })
    const cutoff = now - 3000
    while (p.samples.length > 2 && p.samples[0].t < cutoff) p.samples.shift()
    p.updatedAt = now
    return p
  }

  _rateOf(p) {
    if (!p || p.samples.length < 2) return 0
    const first = p.samples[0], last = p.samples[p.samples.length - 1]
    const dt = (last.t - first.t) / 1000
    if (!(dt > 0)) return 0
    return Math.max(0, Math.round((last.b - first.b) / dt))
  }

  _snapshot(transferred, total, bytesPerSecond, done, state) {
    const percent = total > 0 ? Math.max(0, Math.min(100, Math.floor((transferred / total) * 100))) : (done ? 100 : 0)
    return { transferred, total, percent, bytesPerSecond: done ? 0 : bytesPerSecond, state }
  }

  /** Called by the LAN download stream for every chunk handed to the socket. */
  noteDownloadBytes(transferId, position) {
    this._noteProgress(this.dlState, transferId, position)
  }

  /** Snapshot for a download ticket, or null when the ticket no longer exists. */
  getDownloadProgress(transferId) {
    const ticket = this.tickets.get(transferId)
    if (!ticket) return null
    const p = this.dlState.get(transferId)
    const done = ticket.size === 0 || (p && p.bytes >= ticket.size)
    return this._snapshot(p ? Math.min(ticket.size, p.bytes) : 0, ticket.size, done ? 0 : this._rateOf(p),
      done, done ? 'done' : (p && p.bytes > 0 ? 'active' : 'starting'))
  }

  _noteUpload(rec) {
    const total = rec.size
    const done = rec.state === 'completed' || (total === 0 && rec.state !== 'cancelled' && rec.state !== 'expired')
    return this._noteProgress(this.ulState, rec.transferId, rec.offset ?? 0, { total })
  }

  /** Snapshot for an upload session (phone -> PC), or null when unknown. */
  getUploadProgress(transferId) {
    const rec = this.store.data.uploads[transferId]
    if (!rec) return null
    const p = this.ulState.get(transferId)
    const done = rec.state === 'completed'
    const failed = rec.state === 'expired' || rec.state === 'cancelled'
    return this._snapshot(Math.max(rec.offset ?? 0, p ? Math.min(rec.size, p.bytes) : 0), rec.size,
      done || failed ? 0 : this._rateOf(p), done, done ? 'done' : failed ? 'failed' : ((rec.offset ?? 0) > 0 ? 'active' : 'starting'))
  }

  async runLocked(key, fn) {
    const tail = this.mutex.tails.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise(r => { release = r })
    const next = tail.then(() => gate)
    this.mutex.tails.set(key, next)
    await tail.catch(() => {})
    try { return await fn() } finally {
      release()
      if (this.mutex.tails.get(key) === next) this.mutex.tails.delete(key)
    }
  }

  partPath(rec) { return path.join(this.store.dir, 'uploads', `${rec.transferId}.part`) }

  async initRecovery() {
    let changed = false
    for (const rec of Object.values(this.store.data.uploads)) {
      if (rec.state !== 'uploading' && rec.state !== 'received') continue
      const part = this.partPath(rec)
      let actual = 0
      let exists = true
      try { actual = (await fsp.stat(part)).size } catch { exists = false }
      let offset = Math.min(rec.offset ?? 0, rec.size)
      // Confirmed bytes are authoritative: a longer uncommitted tail is
      // discarded, and a shorter/missing file can only resume from what exists.
      if (actual < offset) offset = actual
      if (!exists) {
        const fh = await fsp.open(part, 'w', 0o600)
        await fh.close()
      } else if (actual !== offset) {
        await fsp.truncate(part, offset)
      }
      if (rec.offset !== offset || rec.state !== (offset === rec.size ? 'received' : 'uploading')) {
        rec.offset = offset
        rec.state = offset === rec.size ? 'received' : 'uploading'
        changed = true
      }
    }
    if (changed) await this.store.save()
  }

  _activeFor(deviceId) {
    const now = this.now()
    let count = 0
    for (const t of this.tickets.values()) if (t.ownerDeviceId === deviceId && t.expiresAt > now) count++
    for (const u of Object.values(this.store.data.uploads)) {
      if (u.ownerDeviceId === deviceId && (u.state === 'uploading' || u.state === 'received') && u.expiresAt > now) count++
    }
    return count
  }

  _checkCapacity(deviceId) {
    if (this._activeFor(deviceId) >= this.config.maxActiveTransfers) {
      throw new BoostError('request/rate_limited', 'too many active transfers', undefined, { headers: { 'Retry-After': '1' } })
    }
  }

  // ---------------------------------------------------------------- downloads
  async createDownload(params = {}, deviceId) {
    if (typeof params.rootId !== 'string' || typeof params.path !== 'string') {
      throw new BoostError('request/validation_failed', 'rootId and path are required')
    }
    if (params.path === '') throw new BoostError('workspace/invalid_path', 'path must not be empty')
    const root = this.ws.get(params.rootId)
    const target = await this.ws.readTarget(root, params.path)
    let st, real = target.real
    try { st = await statBig(real) } catch { throw new BoostError('workspace/path_not_found', 'path not found') }
    if (st.isDirectory()) throw new BoostError('workspace/is_directory', 'target is a directory')
    if (!st.isFile()) throw new BoostError('workspace/path_forbidden', 'target is not a regular file')
    this._checkCapacity(deviceId)
    const etag = etagFromStats(st)
    let sha256
    if (Number(st.size) <= this.config.downloadHashMaxBytes) sha256 = await sha256File(real)
    const now = this.now()
    const transferId = newTransferId('dl')
    const expiresAt = now + this.config.downloadTicketTtlMs
    const name = params.path.split('/').at(-1)
    const ticket = {
      transferId, ownerDeviceId: deviceId, rootId: root.rootId, path: params.path, name,
      size: Number(st.size), mtimeMs: Number(st.mtimeMs), etag, sha256, createdAt: now, expiresAt,
    }
    this.tickets.set(transferId, ticket)
    return {
      transferId, rootId: ticket.rootId, path: ticket.path, name, size: ticket.size,
      mtimeMs: ticket.mtimeMs, etag, ...(sha256 ? { sha256 } : {}), expiresAt,
      contentUrl: `/remote/transfers/${transferId}/content`,
    }
  }

  getDownload(deviceId, transferId) {
    const t = this.tickets.get(transferId)
    if (!t || t.ownerDeviceId !== deviceId) throw new BoostError('transfer/not_found', 'transfer not found')
    if (this.now() >= t.expiresAt) throw new BoostError('transfer/expired', 'download ticket expired')
    return t
  }

  /** Open a stable fd and confirm the source still matches the ticket. */
  async openDownload(deviceId, transferId) {
    const ticket = this.getDownload(deviceId, transferId)
    let root
    try { root = this.ws.get(ticket.rootId) } catch { throw new BoostError('transfer/source_changed', 'source changed') }
    let real
    try { real = (await this.ws.readTarget(root, ticket.path)).real } catch (e) {
      if (e instanceof BoostError && (e.code === 'workspace/path_not_found' || e.code === 'workspace/path_forbidden')) {
        throw new BoostError('transfer/source_changed', 'source changed')
      }
      throw e
    }
    let fh
    try { fh = await fsp.open(real, 'r') } catch (e) {
      if (e.code === 'ENOENT') throw new BoostError('transfer/source_changed', 'source changed')
      throw e
    }
    let st
    try {
      st = await fh.stat({ bigint: true })
      if (!st.isFile() || Number(st.size) !== ticket.size || etagFromStats(st) !== ticket.etag) {
        throw new BoostError('transfer/source_changed', 'source changed during download')
      }
    } catch (e) { await fh.close().catch(() => {}); throw e }
    return { ticket, fh, size: ticket.size }
  }

  // ------------------------------------------------------------------ uploads
  _descriptor(rec) {
    const d = {
      transferId: rec.transferId, state: rec.state, rootId: rec.rootId, path: rec.path,
      size: rec.size, offset: rec.offset, chunkSize: rec.chunkSize, maxChunkBytes: rec.maxChunkBytes,
      conflictPolicy: rec.conflictPolicy,
    }
    if (rec.sha256) d.sha256 = rec.sha256
    if (rec.state !== 'completed') d.expiresAt = rec.expiresAt
    if (rec.state === 'completed') {
      d.finalPath = rec.finalPath
      d.completedAt = rec.completedAt
      d.mtimeMs = rec.mtimeMs
      d.finalSha256 = rec.finalSha256
    }
    return d
  }

  _completion(rec) {
    return {
      transferId: rec.transferId, state: 'completed', rootId: rec.rootId, path: rec.path,
      finalPath: rec.finalPath, size: rec.size, mtimeMs: rec.mtimeMs, sha256: rec.finalSha256,
    }
  }

  async _expire(rec) {
    if ((rec.state === 'uploading' || rec.state === 'received') && this.now() > rec.expiresAt) {
      rec.state = 'expired'
      await fsp.rm(this.partPath(rec), { force: true }).catch(() => {})
      await this.store.save()
      return true
    }
    return false
  }

  async beginUpload(params = {}, deviceId) {
    const key = `${deviceId}:${typeof params?.clientUploadId === 'string' ? params.clientUploadId : 'invalid'}`
    return await this.runLocked(`client:${key}`, async () => await this._beginUpload(params, deviceId))
  }

  async _beginUpload(params = {}, deviceId) {
    if (typeof params.clientUploadId !== 'string' || !UUID_RE.test(params.clientUploadId)) {
      throw new BoostError('request/validation_failed', 'clientUploadId must be a lowercase UUID')
    }
    if (typeof params.rootId !== 'string' || typeof params.path !== 'string') {
      throw new BoostError('request/validation_failed', 'rootId and path are required')
    }
    if (!Number.isSafeInteger(params.size) || params.size < 0) {
      throw new BoostError('request/validation_failed', 'size must be a non-negative integer')
    }
    const size = params.size
    const root = this.ws.get(params.rootId)
    if (params.path === '') throw new BoostError('workspace/invalid_path', 'path must not be empty')
    const parent = await this.ws.parentTarget(root, params.path)
    const existingTarget = await lstatBig(parent.target)
    if (existingTarget?.isSymbolicLink()) throw new BoostError('workspace/symlink_not_allowed', 'target is a symbolic link')
    if (params.sha256 !== undefined && (typeof params.sha256 !== 'string' || !HASH_RE.test(params.sha256))) {
      throw new BoostError('request/validation_failed', 'sha256 must be 64 lowercase hex characters')
    }
    const conflictPolicy = params.conflictPolicy ?? 'fail'
    if (!['fail', 'overwrite', 'rename'].includes(conflictPolicy)) {
      throw new BoostError('request/validation_failed', 'invalid conflictPolicy')
    }
    if (size > this.config.maxUploadBytes) throw new BoostError('workspace/too_large', 'file exceeds upload limit')
    const sha256 = params.sha256
    const paramsHash = crypto.createHash('sha256').update(JSON.stringify({
      rootId: root.rootId, path: params.path, size, sha256: sha256 ?? null, conflictPolicy,
    })).digest('hex')

    const found = Object.values(this.store.data.uploads)
      .find(u => u.ownerDeviceId === deviceId && u.clientUploadId === params.clientUploadId)
    if (found) {
      return await this.runLocked(`upl:${found.transferId}`, async () => {
        await this._expire(found)
        if (found.paramsHash !== paramsHash) throw new BoostError('request/idempotency_conflict', 'clientUploadId reused with different parameters')
        if (found.state === 'cancelled' || found.state === 'expired') throw new BoostError('transfer/state_conflict', 'upload attempt is no longer usable')
        return this._descriptor(found)
      })
    }
    this._checkCapacity(deviceId)
    const now = this.now()
    const transferId = newTransferId('upl')
    const rec = {
      transferId, ownerDeviceId: deviceId, clientUploadId: params.clientUploadId,
      rootId: root.rootId, path: params.path, size, sha256, conflictPolicy, paramsHash,
      offset: 0, chunkSize: this.config.defaultChunkBytes, maxChunkBytes: this.config.maxChunkBytes,
      state: size === 0 ? 'received' : 'uploading', createdAt: now, updatedAt: now,
      expiresAt: now + this.config.uploadIdleTtlMs,
    }
    const part = this.partPath(rec)
    await fsp.writeFile(part, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
    this.store.data.uploads[transferId] = rec
    await this.store.save()
    return await this.runLocked(`upl:${transferId}`, async () => this._descriptor(rec))
  }

  async _ownedUpload(deviceId, transferId) {
    if (!TRANSFER_ID_RE.test(transferId) || !transferId.startsWith('upl_')) throw new BoostError('transfer/not_found', 'transfer not found')
    const rec = this.store.data.uploads[transferId]
    if (!rec || rec.ownerDeviceId !== deviceId) throw new BoostError('transfer/not_found', 'transfer not found')
    return rec
  }

  async uploadStatus(deviceId, transferId) {
    const rec = await this._ownedUpload(deviceId, transferId)
    return await this.runLocked(`upl:${rec.transferId}`, async () => {
      const expired = await this._expire(rec)
      if (expired || rec.state === 'expired') throw new BoostError('transfer/expired', 'upload session expired')
      return this._descriptor(rec)
    })
  }

  async putChunk(deviceId, transferId, { body, contentRange, chunkSha256 }) {
    const rec = await this._ownedUpload(deviceId, transferId)
    return await this.runLocked(`upl:${rec.transferId}`, async () => {
      if (await this._expire(rec) || rec.state === 'expired') throw new BoostError('transfer/expired', 'upload session expired')
      if (rec.state !== 'uploading') {
        throw new BoostError('transfer/state_conflict', 'upload is not accepting chunks', undefined, {
          details: { state: rec.state },
        })
      }
      const m = typeof contentRange === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange.trim()) : null
      if (!m) throw new BoostError('transfer/invalid_range', 'invalid Content-Range')
      const start = Number(m[1]), end = Number(m[2]), total = Number(m[3])
      if (![start, end, total].every(Number.isSafeInteger) || end < start) {
        throw new BoostError('transfer/invalid_range', 'invalid Content-Range')
      }
      if (total !== rec.size) throw new BoostError('transfer/size_mismatch', 'Content-Range total does not match upload size')
      const bodyBytes = end - start + 1
      if (bodyBytes <= 0 || bodyBytes !== body.length || end >= rec.size) {
        throw new BoostError('transfer/invalid_range', 'Content-Range does not match body or upload bounds')
      }
      if (bodyBytes > rec.maxChunkBytes) throw new BoostError('request/too_large', 'chunk exceeds maxChunkBytes')
      if (start !== rec.offset) {
        throw new BoostError('transfer/offset_mismatch', 'chunk offset does not match confirmed offset', {
          expectedOffset: rec.offset, size: rec.size,
        })
      }
      if (chunkSha256 !== undefined) {
        const expected = typeof chunkSha256 === 'string' ? chunkSha256.toLowerCase() : ''
        const actual = crypto.createHash('sha256').update(body).digest('hex')
        const ok = HASH_RE.test(expected) && crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
        if (!ok) throw new BoostError('transfer/checksum_mismatch', 'chunk checksum mismatch', { expectedOffset: rec.offset })
      }
      const part = this.partPath(rec)
      let fh
      try { fh = await fsp.open(part, 'r+') } catch { throw new BoostError('server/internal', 'upload staging file unavailable') }
      try {
        await fh.write(body, 0, body.length, start)
        await fh.sync()
      } catch {
        await fh.truncate(rec.offset).catch(() => {})
        await fh.close().catch(() => {})
        throw new BoostError('server/internal', 'failed to persist chunk')
      }
      await fh.close().catch(() => {})
      const prev = { ...rec }
      rec.offset = end + 1
      rec.updatedAt = this.now()
      rec.expiresAt = rec.updatedAt + this.config.uploadIdleTtlMs
      rec.state = rec.offset === rec.size ? 'received' : 'uploading'
      try { await this.store.save() } catch {
        Object.assign(rec, prev)
        await fsp.truncate(part, prev.offset).catch(() => {})
        throw new BoostError('server/internal', 'failed to commit upload offset')
      }
      this._noteUpload(rec)
      return {
        transferId: rec.transferId, state: rec.state, offset: rec.offset, size: rec.size,
        allBytesReceived: rec.state === 'received',
      }
    })
  }

  async completeUpload(deviceId, transferId) {
    const rec = await this._ownedUpload(deviceId, transferId)
    return await this.runLocked(`upl:${rec.transferId}`, async () => {
      if (rec.state === 'completed') return this._completion(rec)
      if (await this._expire(rec) || rec.state === 'expired') throw new BoostError('transfer/expired', 'upload session expired')
      if (rec.state === 'cancelled') throw new BoostError('transfer/state_conflict', 'upload was cancelled')
      if (rec.offset !== rec.size || rec.state !== 'received') {
        throw new BoostError('transfer/incomplete', 'upload is incomplete', { offset: rec.offset, size: rec.size })
      }
      const part = this.partPath(rec)
      let partStat
      try { partStat = await fsp.stat(part) } catch { throw new BoostError('transfer/incomplete', 'staging data is missing', { offset: rec.offset, size: rec.size }) }
      if (partStat.size !== rec.size) throw new BoostError('transfer/incomplete', 'staging data has wrong size', { offset: rec.offset, size: rec.size })
      if (rec.sha256) {
        const actual = await sha256File(part)
        if (actual !== rec.sha256) throw new BoostError('transfer/checksum_mismatch', 'whole-file checksum mismatch')
      }

      let root
      try { root = this.ws.get(rec.rootId) } catch { throw new BoostError('workspace/root_not_found', 'workspace root is no longer configured') }
      let target
      try { target = await this.ws.parentTarget(root, rec.path) } catch (e) {
        if (e instanceof BoostError && e.code === 'workspace/path_not_found') throw e
        throw e
      }
      let tst = await lstatBig(target.target)
      if (tst?.isSymbolicLink()) throw new BoostError('workspace/symlink_not_allowed', 'target is a symbolic link')
      if (tst?.isDirectory()) throw new BoostError('workspace/is_directory', 'target is a directory')
      if (tst && !tst.isFile()) throw new BoostError('workspace/path_forbidden', 'target is a special file')
      let finalPath = rec.path, finalTarget = target.target
      if (tst) {
        if (rec.conflictPolicy === 'fail') throw new BoostError('workspace/already_exists', 'target already exists', { path: rec.path })
        if (rec.conflictPolicy === 'rename') {
          const base = target.base
          const dot = base.lastIndexOf('.')
          const stem = dot > 0 ? base.slice(0, dot) : base
          const ext = dot > 0 ? base.slice(dot) : ''
          let chosen = null
          for (let n = 1; n < 10000; n++) {
            const name = `${stem} (${n})${ext}`
            if (Buffer.byteLength(name, 'utf8') > 255 || /[. ]$/.test(name)) continue
            const candidate = path.join(target.parentReal, name)
            if (!(await lstatBig(candidate))) { chosen = name; finalTarget = candidate; break }
          }
          if (!chosen) throw new BoostError('workspace/already_exists', 'unable to pick a unique target name')
          finalPath = target.parentWire ? `${target.parentWire}/${chosen}` : chosen
        }
      }
      let finalSha
      try { finalSha = rec.sha256 ?? await sha256File(part) } catch { throw new BoostError('server/internal', 'unable to hash upload') }
      const tmp = path.join(target.parentReal, `.bc-tmp-${crypto.randomBytes(8).toString('hex')}`)
      let srcFh, dstFh
      try {
        dstFh = await fsp.open(tmp, 'wx', 0o600)
        srcFh = await fsp.open(part, 'r')
        const buf = Buffer.allocUnsafe(1024 * 1024)
        let pos = 0
        for (;;) {
          const { bytesRead } = await srcFh.read(buf, 0, buf.length, pos)
          if (bytesRead === 0) break
          let off = 0
          while (off < bytesRead) {
            const { bytesWritten } = await dstFh.write(buf, off, bytesRead - off)
            if (bytesWritten <= 0) throw new Error('short write')
            off += bytesWritten
          }
          pos += bytesRead
        }
        if (pos !== rec.size) throw new BoostError('transfer/incomplete', 'staging data changed')
        await dstFh.sync()
        await dstFh.close(); dstFh = null
        await srcFh.close(); srcFh = null
        await fsp.rename(tmp, finalTarget)
      } catch (e) {
        if (dstFh) await dstFh.close().catch(() => {})
        if (srcFh) await srcFh.close().catch(() => {})
        await fsp.rm(tmp, { force: true }).catch(() => {})
        if (e instanceof BoostError) throw e
        if (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES') {
          throw new BoostError('workspace/already_exists', 'unable to finalize target')
        }
        throw new BoostError('server/internal', 'failed to finalize upload')
      }
      let fst
      try { fst = await statBig(finalTarget) } catch { fst = { mtimeMs: BigInt(this.now()) } }
      rec.state = 'completed'
      rec.completedAt = this.now()
      rec.updatedAt = rec.completedAt
      rec.finalPath = finalPath
      rec.finalSha256 = finalSha
      rec.mtimeMs = Number(fst.mtimeMs)
      try { await this.store.save() } catch { throw new BoostError('server/internal', 'failed to record completed upload') }
      this._noteUpload(rec)
      await fsp.rm(part, { force: true }).catch(() => {})
      return this._completion(rec)
    })
  }

  async cancelUpload(deviceId, transferId) {
    const rec = await this._ownedUpload(deviceId, transferId)
    return await this.runLocked(`upl:${rec.transferId}`, async () => {
      if (rec.state === 'completed') throw new BoostError('transfer/state_conflict', 'completed upload cannot be cancelled')
      if (rec.state === 'cancelled') return { transferId, state: 'cancelled' }
      await fsp.rm(this.partPath(rec), { force: true }).catch(() => {})
      rec.state = 'cancelled'; rec.updatedAt = this.now()
      await this.store.save()
      return { transferId, state: 'cancelled' }
    })
  }

  revokeDevice(deviceId) {
    for (const [id, t] of this.tickets) if (t.ownerDeviceId === deviceId) this.tickets.delete(id)
    for (const [id, rec] of Object.entries(this.store.data.uploads)) {
      if (rec.ownerDeviceId === deviceId) {
        delete this.store.data.uploads[id]
        void fsp.rm(this.partPath(rec), { force: true }).catch(() => {})
      }
    }
  }

  async cleanupExpired() {
    const now = this.now()
    for (const [id, t] of this.tickets) if (now >= t.expiresAt) this.tickets.delete(id)
    let changed = false
    for (const rec of Object.values(this.store.data.uploads)) {
      if ((rec.state === 'uploading' || rec.state === 'received') && now > rec.expiresAt) {
        rec.state = 'expired'; changed = true
        await fsp.rm(this.partPath(rec), { force: true }).catch(() => {})
      }
    }
    if (changed) await this.store.save()
  }
}
