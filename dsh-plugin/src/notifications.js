/**
 * In-memory ring of desktop activity notifications that paired phones pull.
 * The phone decides whether it wants to show them (its own setting); the host
 * only records short, safe summaries (never tokens, paths or whole messages).
 */
const NOTIFICATION_TTL_MS = 12 * 60 * 60_000
const MAX_ITEMS = 200

export class Notifier {
  constructor({ now = Date.now } = {}) {
    this.now = now
    this.seq = 0
    this.items = []
  }

  /** Record one notification for each target device. */
  emit(deviceIds, { kind, title, body, sessionId } = {}) {
    const ids = [...new Set((Array.isArray(deviceIds) ? deviceIds : []).filter(id => typeof id === 'string' && id))]
    if (ids.length === 0) return
    const createdAt = this.now()
    for (const deviceId of ids) {
      const rec = {
        seq: ++this.seq, deviceId, kind: String(kind || 'info').slice(0, 32),
        title: String(title || '').slice(0, 120), body: String(body || '').slice(0, 500), createdAt,
      }
      if (typeof sessionId === 'string' && sessionId) rec.sessionId = sessionId.slice(0, 128)
      this.items.push(rec)
    }
    const cutoff = createdAt - NOTIFICATION_TTL_MS
    this.items = this.items.filter(x => x.createdAt >= cutoff).slice(-MAX_ITEMS)
  }

  /**
   * Items newer than `afterSeq` for one device, plus the cursor to send next.
   * Without a numeric afterSeq (first call) only the cursor is returned, so a
   * newly enabled phone does not replay old notifications.
   */
  pull(deviceId, afterSeq) {
    const bootstrap = !Number.isSafeInteger(afterSeq)
    const after = bootstrap ? 0 : afterSeq
    const now = this.now()
    const items = bootstrap ? [] : this.items
      .filter(x => x.deviceId === deviceId && x.seq > after && x.createdAt >= now - NOTIFICATION_TTL_MS)
      .slice(0, 30)
      .map(({ deviceId: _deviceId, ...rest }) => rest)
    return { items, cursor: this.seq }
  }
}
