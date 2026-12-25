import { BoostError } from './errors.js'
import { normalizeDurableEvent } from './normalizer.js'
import { parseCursor } from './auth.js'

/**
 * Session event engine: deterministic durable seq allocation, per-session ring,
 * atomic SSE subscription capture, ephemeral fan-out and device revocation.
 * DSH's log is the authority; the ring is only a bounded replay cache.
 */
export class EventHub {
  constructor({ store, config, loadRaw, runtimeView, now = Date.now, log = () => {} }) {
    this.store = store
    this.config = config
    this.loadRaw = loadRaw
    this.runtimeView = runtimeView
    this.now = now
    this.log = log
    this.states = new Map()
    this.subs = new Map()
    this._tails = new Map()
    this._subSeq = 0
  }

  async _lock(sessionId, fn) {
    const tail = this._tails.get(sessionId) ?? Promise.resolve()
    let release
    const gate = new Promise(r => { release = r })
    const queued = tail.then(() => gate)
    this._tails.set(sessionId, queued)
    await tail.catch(() => {})
    try { return await fn() } finally {
      release()
      if (this._tails.get(sessionId) === queued) this._tails.delete(sessionId)
    }
  }

  _state(sessionId) {
    let st = this.states.get(sessionId)
    if (!st) {
      st = {
        id: sessionId, epoch: this.store.epochFor(sessionId), loaded: false,
        lastRawSeq: -1, nextSeq: 1, ring: [],
      }
      this.states.set(sessionId, st)
    }
    return st
  }

  headSeq(sessionId) { return (this.states.get(sessionId)?.nextSeq ?? 1) - 1 }

  async _load(st) {
    if (st.loaded) return
    const raw = await this.loadRaw(st.id)
    st.loaded = true
    st.lastRawSeq = -1
    st.nextSeq = 1
    st.ring = []
    st.epoch = this.store.epochFor(st.id)
    this._applyRaw(st, raw, false)
  }

  _applyRaw(st, rawEvents, broadcast) {
    const pending = (Array.isArray(rawEvents) ? rawEvents : [])
      .filter(e => e && Number.isFinite(e.seq) && e.seq > st.lastRawSeq)
      .sort((a, b) => a.seq - b.seq)
    for (const raw of pending) {
      if (raw.seq <= st.lastRawSeq) continue
      st.lastRawSeq = raw.seq
      const ev = normalizeDurableEvent(raw, st.id, st.nextSeq)
      if (!ev) continue
      st.nextSeq += 1
      this._pushRing(st, ev)
      if (broadcast) this._broadcastDurable(st, ev)
    }
  }

  _pushRing(st, ev) {
    if (this.config.eventRingSize <= 0) { st.ring = []; return }
    // Retention TTL is measured from when this process admitted the event, not
    // from the source timestamp, so replaying old fixture/log events is valid.
    Object.defineProperty(ev, '__admittedAt', { value: this.now(), enumerable: false, configurable: true })
    st.ring.push(ev)
    while (st.ring.length > this.config.eventRingSize) st.ring.shift()
    if (this.config.eventRingTtlMs >= 0) {
      const cutoff = this.now() - this.config.eventRingTtlMs
      while (st.ring.length && st.ring[0].__admittedAt < cutoff) st.ring.shift()
    }
  }

  async ensureLoaded(sessionId) {
    return await this._lock(sessionId, async () => {
      const st = this._state(sessionId)
      await this._load(st)
      return st
    })
  }

  /** Feed a cold history snapshot into the replay cache without re-emitting to subscribers. */
  async syncFromSnapshot(sessionId, rawEvents) {
    return await this._lock(sessionId, async () => {
      const st = this._state(sessionId)
      if (!st.loaded) {
        st.loaded = true
        st.lastRawSeq = -1; st.nextSeq = 1; st.ring = []
      }
      this._applyRaw(st, rawEvents, false)
      return { headSeq: st.nextSeq - 1, epoch: st.epoch }
    })
  }

  /** Called by the session/event listener; ordering is serialized per session. */
  onSessionEvent(sessionId, rawEvent) {
    void this._lock(sessionId, async () => {
      const st = this._state(sessionId)
      if (!st.loaded) await this._load(st)
      this._applyRaw(st, [rawEvent], true)
    }).catch(e => this.log('event_ingest_error', { code: e?.code ?? 'internal' }))
  }

  _sseHeaders(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Boost-Protocol': '1',
    })
  }

  _durableFrame(st, ev) {
    return `id: ${st.epoch}:${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
  }

  _frame(frame) {
    return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`
  }

  _capture(st, lastEventId) {
    const headSeq = st.nextSeq - 1
    const earliest = st.ring.length ? st.ring[0].seq : null
    if (lastEventId === undefined) {
      return { kind: 'ready', frame: { type: 'ready', v: 1, sessionId: st.id, epoch: st.epoch, headSeq, resuming: false, replayFromSeq: null }, replay: [] }
    }
    const cursor = parseCursor(lastEventId)
    const resync = reason => ({
      kind: 'resync',
      frame: { type: 'resync_required', sessionId: st.id, reason, headSeq, earliestAvailableSeq: earliest },
    })
    if (!cursor) return resync('cursor_invalid')
    if (cursor.epoch !== st.epoch) return resync('epoch_mismatch')
    if (cursor.seq > headSeq) return resync('cursor_ahead')
    const base = { type: 'ready', v: 1, sessionId: st.id, epoch: st.epoch, headSeq, resuming: true }
    if (cursor.seq === headSeq) return { kind: 'ready', frame: { ...base, replayFromSeq: null }, replay: [] }
    const contiguous = st.ring.length > 0 && earliest <= cursor.seq + 1 && st.ring.at(-1).seq === headSeq
    if (!contiguous) return resync('cursor_evicted')
    const replay = st.ring.filter(ev => ev.seq > cursor.seq && ev.seq <= headSeq)
    if (replay.length === 0 || replay[0].seq !== cursor.seq + 1) return resync('cursor_evicted')
    return { kind: 'ready', frame: { ...base, replayFromSeq: cursor.seq + 1 }, replay }
  }

  deviceStreamCount(deviceId) {
    let n = 0
    for (const set of this.subs.values()) for (const sub of set) if (!sub.closed && sub.deviceId === deviceId) n++
    return n
  }

  connectedToken(tokenId) {
    for (const set of this.subs.values()) for (const sub of set) if (!sub.closed && sub.deviceTokenId === tokenId) return true
    return false
  }

  async subscribe({ sessionId, deviceId, deviceTokenId, lastEventId, res }) {
    return await this._lock(sessionId, async () => {
      const st = this._state(sessionId)
      await this._load(st)
      if (this.deviceStreamCount(deviceId) >= this.config.maxStreamsPerDevice) {
        throw new BoostError('server/too_many_streams', 'too many concurrent streams for this device', undefined, {
          headers: { 'Retry-After': '5' },
        })
      }
      const state = await this.runtimeView(sessionId, deviceId)
      const cap = this._capture(st, lastEventId)
      if (cap.kind === 'resync') {
        this._sseHeaders(res)
        res.end(this._frame(cap.frame))
        return
      }
      cap.frame.state = state
      const sub = {
        id: ++this._subSeq, sessionId, deviceId, deviceTokenId, res, epoch: st.epoch,
        queue: [], blocked: false, closed: false, ending: false, heartbeat: null,
      }
      let set = this.subs.get(sessionId)
      if (!set) this.subs.set(sessionId, set = new Set())
      set.add(sub)
      this._sseHeaders(res)
      res.on('drain', () => { sub.blocked = false; this._flush(sub) })
      res.on('close', () => this._cleanup(sub))
      res.on('error', () => this._cleanup(sub))
      const raw = [this._frame(cap.frame), ...cap.replay.map(ev => this._durableFrame(st, ev))]
      for (const chunk of raw) sub.queue.push(chunk)
      sub.heartbeat = setInterval(() => {
        if (!sub.closed && !sub.ending) this._queue(sub, ': hb\n\n')
      }, this.config.heartbeatMs)
      sub.heartbeat.unref?.()
      this._flush(sub)
    })
  }

  _flush(sub) {
    if (sub.closed || sub.blocked) return
    while (sub.queue.length > 0) {
      const chunk = sub.queue.shift()
      let ok = true
      try { ok = sub.res.write(chunk) } catch { this._cleanup(sub); return }
      if (ok === false) { sub.blocked = true; return }
    }
    if (sub.ending) {
      try { sub.res.end() } catch {}
      this._cleanup(sub)
    }
  }

  _queue(sub, chunk) {
    if (sub.closed || sub.ending) return
    sub.queue.push(chunk)
    this._flush(sub)
  }

  _cleanup(sub) {
    if (sub.closed) return
    sub.closed = true
    if (sub.heartbeat) clearInterval(sub.heartbeat)
    const set = this.subs.get(sub.sessionId)
    if (set) { set.delete(sub); if (set.size === 0) this.subs.delete(sub.sessionId) }
  }

  _end(sub, frame) {
    if (sub.closed) return
    if (sub.heartbeat) { clearInterval(sub.heartbeat); sub.heartbeat = null }
    if (frame) sub.queue.push(this._frame(frame))
    sub.ending = true
    this._flush(sub)
  }

  _broadcastDurable(st, ev) {
    const set = this.subs.get(st.id)
    if (!set || set.size === 0) return
    const chunk = this._durableFrame(st, ev)
    for (const sub of [...set]) this._queue(sub, chunk)
  }

  broadcastEphemeral(sessionId, frame, deviceId) {
    const set = this.subs.get(sessionId)
    if (!set || set.size === 0) return
    const chunk = this._frame(frame)
    for (const sub of [...set]) {
      if (deviceId !== undefined && sub.deviceId !== deviceId) continue
      this._queue(sub, chunk)
    }
  }

  closeDevice(deviceId, reason = 'device_revoked') {
    for (const set of [...this.subs.values()]) {
      for (const sub of [...set]) {
        if (sub.deviceId === deviceId) this._end(sub, { type: 'revoked', reason })
      }
    }
  }

  closeAll(reason = 'shutdown') {
    for (const set of [...this.subs.values()]) {
      for (const sub of [...set]) {
        this._end(sub, { type: 'server_draining', reason, retryAfterMs: 1000 })
      }
    }
  }
}
