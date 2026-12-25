import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { newEpoch } from './auth.js'

const EMPTY = () => ({
  version: 1,
  hub: null,
  authGeneration: 1,
  epochs: {},
  devices: [],
  uploads: {},
  creates: {},
  messages: {},
  fileOffers: {},
  fileKeepDirectory: false,
})

/**
 * Private plugin storage. Secrets are never written here except the DSH
 * credentials record managed by the Host; devices store only SHA-256 hashes.
 */
export class Store {
  constructor(dataDir, { now = Date.now } = {}) {
    this.dir = dataDir
    this.file = path.join(dataDir, 'state.json')
    this.now = now
    this.data = EMPTY()
    this._write = Promise.resolve()
    this._dirty = false
  }

  async init() {
    await fsp.mkdir(path.join(this.dir, 'uploads'), { recursive: true })
    try {
      const raw = await fsp.readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      this.data = { ...EMPTY(), ...parsed }
      if (!this.data.hub?.deviceId) this.data.hub = null
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // A corrupt private store must not silently resurrect stale tokens.
        const corrupt = `${this.file}.corrupt-${Date.now()}`
        await fsp.rename(this.file, corrupt).catch(() => {})
      }
      this.data = EMPTY()
    }
    return this
  }

  async ensureHub(name = 'DSH Host') {
    if (!this.data.hub) {
      this.data.hub = {
        deviceId: crypto.randomUUID(),
        name: String(name || 'DSH Host'),
        createdAt: this.now(),
      }
      await this.save()
    } else if (name && this.data.hub.name !== name) {
      this.data.hub.name = String(name)
      await this.save()
    }
    return this.data.hub
  }

  async save() {
    const run = async () => {
      const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
      const body = JSON.stringify(this.data)
      const fh = await fsp.open(tmp, 'w', 0o600)
      try {
        await fh.writeFile(body, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      await fsp.rename(tmp, this.file)
    }
    this._write = this._write.then(run, run)
    return this._write
  }

  epochFor(sessionId) {
    let epoch = this.data.epochs[sessionId]
    if (!epoch) {
      epoch = newEpoch()
      this.data.epochs[sessionId] = epoch
      void this.save().catch(() => {})
    }
    return epoch
  }

  prune() {
    const now = this.now()
    const cutoff = now - 7 * 24 * 3600 * 1000
    for (const [id, rec] of Object.entries(this.data.creates)) {
      if ((rec.at ?? 0) < cutoff) delete this.data.creates[id]
    }
    for (const [id, rec] of Object.entries(this.data.messages)) {
      if ((rec.at ?? 0) < cutoff) delete this.data.messages[id]
    }
  }
}

/** Serialize async work per string key (upload chunks, subscription capture). */
export class KeyedMutex {
  constructor() { this.queues = new Map() }
  async run(key, fn) {
    const prev = this.queues.get(key) ?? Promise.resolve()
    let release
    const next = new Promise(r => { release = r })
    const chain = prev.then(() => next)
    this.queues.set(key, chain)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.queues.get(key) === chain) this.queues.delete(key)
    }
  }
}
