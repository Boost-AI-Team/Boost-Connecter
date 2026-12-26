import { BoostError } from './errors.js'
import { newApprovalId } from './auth.js'

/** How long a timed ask_user_question stays answerable on the phone after its foreground wait. */
const QUESTION_CONTINUED_TTL_MS = 30 * 60_000

/**
 * Public, path-free view of DSH's live inbox queue. Context injection items
 * are not human queued prompts and stay private to the host.
 */
export function queueView(state) {
  if (!Array.isArray(state?.queue)) return []
  const out = []
  for (const item of state.queue) {
    if (!item || item.placement === 'context') continue
    const itemId = item.id === undefined || item.id === null ? '' : String(item.id)
    if (!itemId) continue
    let text = ''
    if (Array.isArray(item.content)) {
      const parts = []
      for (const part of item.content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
        else if (part.type === 'image') parts.push('[图片]')
        else if (part.type) parts.push('[附件]')
      }
      text = parts.join('\n').slice(0, 4000)
    }
    out.push({
      itemId,
      placement: item.placement === 'steering' ? 'steering' : 'queued',
      ...(typeof item.rpcId === 'string' && item.rpcId ? { clientMessageId: item.rpcId } : {}),
      text,
    })
  }
  return out
}

/** Strip a DSH user-question batch to wire-safe, phone-renderable fields. */
function publicQuestions(questions) {
  if (!Array.isArray(questions)) return []
  const out = []
  for (const q of questions) {
    if (!q || typeof q.id !== 'string' || typeof q.question !== 'string') continue
    const item = { id: q.id.slice(0, 256), question: q.question.slice(0, 4096) }
    if (typeof q.detail === 'string') item.detail = q.detail.slice(0, 8192)
    if (typeof q.header === 'string') item.header = q.header.slice(0, 256)
    if (q.multiSelect === true) item.multiSelect = true
    if (Array.isArray(q.options)) {
      item.options = q.options
        .filter(o => o && typeof o.label === 'string')
        .map(o => ({ label: o.label.slice(0, 512), ...(typeof o.description === 'string' ? { description: o.description.slice(0, 2048) } : {}) }))
    }
    if (q.intent && typeof q.intent === 'object') {
      const src = q.intent
      const intent = { kind: typeof src.kind === 'string' ? src.kind.slice(0, 64) : '' }
      if (typeof src.approve === 'string') intent.approve = src.approve.slice(0, 512)
      if (typeof src.reject === 'string') intent.reject = src.reject.slice(0, 512)
      if (src.remember && typeof src.remember === 'object') {
        intent.remember = {}
        if (typeof src.remember.approve === 'string') intent.remember.approve = src.remember.approve.slice(0, 512)
        if (typeof src.remember.reject === 'string') intent.remember.reject = src.remember.reject.slice(0, 512)
      }
      if (src.subject && typeof src.subject === 'object' && typeof src.subject.name === 'string') {
        intent.subject = { name: src.subject.name.slice(0, 512) }
      }
      if (src.display && typeof src.display === 'object') {
        intent.display = {}
        for (const key of ['question', 'detail', 'approve']) {
          const map = src.display[key]
          if (!map || typeof map !== 'object') continue
          const clean = {}
          for (const [locale, text] of Object.entries(map)) {
            if (typeof text === 'string') clean[locale.slice(0, 16)] = text.slice(0, 4096)
          }
          if (Object.keys(clean).length) intent.display[key] = clean
        }
      }
      item.intent = intent
    }
    out.push(item)
  }
  return out
}

/**
 * Session-level approval ownership and the single-answerer waterfall bridge.
 * Ownership is process memory only and resets to desktop on every start.
 */
export class ApprovalBridge {
  constructor({ store, events, config, notify = () => {}, now = Date.now, log = () => {} }) {
    this.notify = notify
    this.store = store
    this.events = events
    this.config = config
    this.now = now
    this.log = log
    this.owners = new Map()
    this.pending = new Map()
    this.records = new Map()
    this.recent = new Map()
    this.pendingQuestions = new Map()
    this.questionRecords = new Map()
    // Resolved lazily from the host context; used to deliver a late answer to a
    // timed ask_user_question that already returned its `pending` result.
    this.getUserQuestions = null
  }

  /** Online paired device, else any active paired device; null when none is paired. */
  _askDevice() {
    const active = this.store.data.devices.filter(d =>
      !d.revokedAt && d.generation === this.store.data.authGeneration)
    if (active.length === 0) return null
    const online = active.find(d => { try { return this.events?.connectedToken?.(d.tokenId) === true } catch { return false } })
    return online ?? active[0]
  }

  isDeviceActive(deviceId) {
    return this.store.data.devices.some(d =>
      d.deviceId === deviceId && !d.revokedAt && d.generation === this.store.data.authGeneration)
  }

  ownerFor(sessionId) {
    return { ...(this.owners.get(sessionId) ?? { mode: 'desktop' }) }
  }

  setOwner(sessionId, owner) { this.owners.set(sessionId, owner) }

  hasPending(sessionId) {
    for (const rec of this.pending.values()) if (rec.sessionId === sessionId) return true
    for (const rec of this.pendingQuestions.values()) if (rec.sessionId === sessionId) return true
    return false
  }

  publicApproval(rec) {
    const d = {
      approvalId: rec.approvalId, sessionId: rec.sessionId, toolName: rec.toolName,
      requestedAt: rec.requestedAt, expiresAt: rec.expiresAt,
    }
    for (const key of ['callId', 'reason', 'displayReason']) if (rec[key] !== undefined) d[key] = rec[key]
    return d
  }

  /** Registered with ctx.on('approval/request', handler, { prepend: true }). */
  async handleRequest(req, next) {
    const sessionId = String(req?.agent?.id ?? '')
    const owner = this.owners.get(sessionId) ?? { mode: 'desktop' }
    if (owner.mode !== 'remote') return next()
    if (!this.isDeviceActive(owner.deviceId)) return 'unavailable'
    const now = this.now()
    const rec = {
      approvalId: newApprovalId(), sessionId, ownerDeviceId: owner.deviceId,
      toolName: String(req.toolName ?? 'tool').slice(0, 256),
      requestedAt: now, expiresAt: now + this.config.approvalTtlMs, settled: false,
      resolve: null, timer: null, signal: req.signal, abort: null,
    }
    if (req.callId !== undefined) rec.callId = String(req.callId).slice(0, 256)
    if (typeof req.reason === 'string') rec.reason = req.reason.slice(0, 4096)
    if (req.displayReason && typeof req.displayReason === 'object') {
      const dr = {}
      for (const [k, v] of Object.entries(req.displayReason)) if (typeof v === 'string') dr[k.slice(0, 32)] = v.slice(0, 4096)
      if (Object.keys(dr).length) rec.displayReason = dr
    }
    this.pending.set(rec.approvalId, rec)
    this.records.set(rec.approvalId, rec)
    const promise = new Promise(resolve => { rec.resolve = resolve })
    rec.timer = setTimeout(() => {
      this._settle(rec, 'unavailable', 'timeout')
    }, this.config.approvalTtlMs)
    rec.timer.unref?.()
    if (req.signal) {
      if (req.signal.aborted) {
        this._settle(rec, 'cancelled', 'aborted')
      } else {
        rec.abort = () => { this._settle(rec, 'cancelled', 'aborted') }
        req.signal.addEventListener('abort', rec.abort, { once: true })
      }
    }
    if (!rec.settled) {
      this.events.broadcastEphemeral(sessionId, { type: 'approval.requested', ...this.publicApproval(rec) }, rec.ownerDeviceId)
      try {
        this.notify({
          kind: 'permission', title: '申请权限',
          body: rec.toolName + (rec.reason ? ' · ' + rec.reason.slice(0, 140) : ''), sessionId,
        })
      } catch {}
    }
    return await promise
  }

  _settle(rec, outcome, resolvedBy) {
    if (rec.settled) return false
    rec.settled = true
    rec.outcome = outcome
    rec.resolvedBy = resolvedBy
    rec.resolvedAt = this.now()
    if (rec.timer) clearTimeout(rec.timer)
    if (rec.signal && rec.abort) rec.signal.removeEventListener('abort', rec.abort)
    this.pending.delete(rec.approvalId)
    const record = {
      approvalId: rec.approvalId, sessionId: rec.sessionId, outcome,
      resolvedBy, resolvedAt: rec.resolvedAt,
    }
    rec.record = record
    let list = this.recent.get(rec.ownerDeviceId)
    if (!list) this.recent.set(rec.ownerDeviceId, list = [])
    list.push(record)
    const cutoff = rec.resolvedAt - 10 * 60_000
    const trimmed = list.filter(r => r.resolvedAt >= cutoff).slice(-20)
    this.recent.set(rec.ownerDeviceId, trimmed)
    this.events.broadcastEphemeral(rec.sessionId, { type: 'approval.resolved', ...record }, rec.ownerDeviceId)
    if (rec.resolve) rec.resolve(outcome)
    return true
  }

  approve(deviceId, params = {}) {
    if (typeof params.sessionId !== 'string' || typeof params.approvalId !== 'string'
      || (params.decision !== 'allow' && params.decision !== 'reject')) {
      throw new BoostError('request/validation_failed', 'sessionId, approvalId and a valid decision are required')
    }
    const rec = this.records.get(params.approvalId)
    if (!rec || rec.sessionId !== params.sessionId) throw new BoostError('approval/not_found', 'approval request not found')
    if (rec.ownerDeviceId !== deviceId) {
      if (rec.settled) throw new BoostError('approval/already_resolved', 'approval already resolved', {
        outcome: rec.outcome, resolvedBy: rec.resolvedBy,
      })
      // Only remote-owned requests enter this bridge's pending table, so a
      // pending record belonging to someone else is always a remote owner.
      throw new BoostError('approval/not_owned', 'approval belongs to another answerer', { ownerMode: 'remote' })
    }
    if (rec.settled) {
      throw new BoostError('approval/already_resolved', 'approval already resolved', {
        outcome: rec.outcome, resolvedBy: rec.resolvedBy,
      })
    }
    const outcome = params.decision === 'allow' ? 'allowed-once' : 'rejected'
    if (!this._settle(rec, outcome, 'device')) {
      throw new BoostError('approval/already_resolved', 'approval already resolved', {
        outcome: rec.outcome, resolvedBy: rec.resolvedBy,
      })
    }
    return { approvalId: rec.approvalId, outcome }
  }

  publicQuestion(rec) {
    return {
      questionId: rec.questionId, sessionId: rec.sessionId, questions: rec.questions,
      requestedAt: rec.requestedAt, expiresAt: rec.expiresAt,
      ...(rec.phase === 'continued' ? { continued: true } : {}),
    }
  }

  /** Everything still answerable on this phone, across all sessions (any app page). */
  pendingQuestionsForDevice(deviceId) {
    return [...this.pendingQuestions.values()]
      .filter(q => q.ownerDeviceId === deviceId && !q.settled)
      .sort((a, b) => a.requestedAt - b.requestedAt || (a.questionId < b.questionId ? -1 : 1))
      .map(q => this.publicQuestion(q))
  }

  /**
   * DSH `user-questions/request` waterfall.
   *
   * - Computer-use consent / plan review (questions carrying an `intent`) are
   *   claimed only for sessions whose approval owner is this phone.
   * - Ordinary agent questions (`ask_user_question`, no intent) are shown on
   *   the phone even when approvals stay on the desktop: the phone is the
   *   answerer as long as a paired device exists; otherwise the request falls
   *   through to DSH's own desktop UI.
   * - A timed `ask_user_question` (`wait.timed`) that expires keeps the record
   *   answerable: the bridge rejects the foreground wait with the signal's
   *   reason (DSH turns that into its `pending` result), and a later phone
   *   answer is delivered through `ctx.userQuestions.answer(agent, callId, …)`.
   */
  async handleQuestionRequest(req, next) {
    const sessionId = String(req?.agent?.id ?? '')
    const owner = this.owners.get(sessionId) ?? { mode: 'desktop' }
    const questions = publicQuestions(req?.questions)
    if (questions.length === 0) return next()
    let targetDeviceId = null
    if (owner.mode === 'remote') {
      if (!this.isDeviceActive(owner.deviceId)) return next()
      targetDeviceId = owner.deviceId
    } else if (questions.every(q => !q.intent)) {
      const device = this._askDevice()
      if (device) targetDeviceId = device.deviceId
    }
    if (!targetDeviceId) return next()
    const wait = req?.wait && typeof req.wait === 'object' && typeof req.wait.callId === 'string'
      ? { callId: req.wait.callId.slice(0, 256), timed: req.wait.timed === true } : null
    const now = this.now()
    const rec = {
      questionId: 'q_' + newApprovalId().slice(4),
      sessionId, ownerDeviceId: targetDeviceId, questions,
      requestedAt: now, expiresAt: now + this.config.approvalTtlMs,
      settled: false, phase: 'waiting', resolve: null, reject: null,
      timer: null, signal: req.signal, abort: null, wait,
      agent: req.agent ?? null,
    }
    this.pendingQuestions.set(rec.questionId, rec)
    this.questionRecords.set(rec.questionId, rec)
    if (this.questionRecords.size > 256) {
      const oldest = [...this.questionRecords.values()].sort((a, b) => a.requestedAt - b.requestedAt).slice(0, this.questionRecords.size - 256)
      for (const item of oldest) this.questionRecords.delete(item.questionId)
    }
    const promise = new Promise((resolve, reject) => { rec.resolve = resolve; rec.reject = reject })
    // Timed waits end through DSH's abort signal, which carries the timeout
    // reason. The long timer here is only a safety net for abandoned records.
    rec.timer = setTimeout(() => { this._expireQuestion(rec) }, rec.wait?.timed ? 24 * 60 * 60_000 : this.config.approvalTtlMs)
    rec.timer.unref?.()
    if (req.signal) {
      rec.abort = () => { this._abortQuestion(rec) }
      if (req.signal.aborted) rec.abort()
      else req.signal.addEventListener('abort', rec.abort, { once: true })
    }
    if (!rec.settled && rec.phase === 'waiting') {
      this.events.broadcastEphemeral(sessionId, { type: 'question.requested', ...this.publicQuestion(rec) }, rec.ownerDeviceId)
      try {
        const first = rec.questions[0] || {}
        this.notify({
          kind: 'question', title: '智能体提问',
          body: String(first.question || '').slice(0, 180), sessionId, deviceId: rec.ownerDeviceId,
        })
      } catch {}
    }
    return await promise
  }

  /** Foreground wait ended before an answer (usually a timed question's timeout). */
  _abortQuestion(rec) {
    if (rec.settled) return
    if (rec.wait?.timed) {
      // Keep the record answerable on the phone; DSH marks the call continued
      // after our rejection and accepts a late answer through userQuestions.answer.
      rec.phase = 'continued'
      rec.expiresAt = this.now() + QUESTION_CONTINUED_TTL_MS
      if (rec.timer) clearTimeout(rec.timer)
      rec.timer = setTimeout(() => { this._expireQuestion(rec) }, QUESTION_CONTINUED_TTL_MS)
      rec.timer.unref?.()
      if (rec.signal && rec.abort) rec.signal.removeEventListener('abort', rec.abort)
      rec.abort = null
      const reject = rec.reject
      rec.reject = null
      rec.resolve = null
      const reason = rec.signal && rec.signal.reason !== undefined
        ? rec.signal.reason
        : Object.assign(new Error('ask_user_question timed out before the user answered'), { name: 'UserQuestionError', code: 'ASK_TIMED_OUT' })
      if (reject) reject(reason)
      if (!rec.settled) {
        this.events.broadcastEphemeral(rec.sessionId, { type: 'question.continued', ...this.publicQuestion(rec) }, rec.ownerDeviceId)
      }
      return
    }
    this._settleQuestion(rec, 'cancelled', 'aborted')
  }

  /** Timer: blocking questions time out as before; continued ones are dropped after their TTL. */
  _expireQuestion(rec) {
    if (rec.settled) return
    if (rec.phase === 'continued') {
      this._dropQuestion(rec, 'expired', 'timeout')
      return
    }
    if (rec.wait?.timed) {
      this._dropQuestion(rec, 'cancelled', 'aborted')
      return
    }
    this._settleQuestion(rec, 'timeout', 'timeout')
  }

  _settleQuestion(rec, outcome, resolvedBy, answers) {
    if (rec.settled) return false
    rec.settled = true
    rec.outcome = outcome
    rec.resolvedBy = resolvedBy
    rec.resolvedAt = this.now()
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null }
    if (rec.signal && rec.abort) rec.signal.removeEventListener('abort', rec.abort)
    rec.abort = null
    this.pendingQuestions.delete(rec.questionId)
    this.events.broadcastEphemeral(rec.sessionId, {
      type: 'question.resolved', questionId: rec.questionId, sessionId: rec.sessionId,
      outcome, resolvedBy, resolvedAt: rec.resolvedAt,
    }, rec.ownerDeviceId)
    const resolve = rec.resolve
    rec.resolve = null
    rec.reject = null
    if (resolve) {
      resolve({
        answers: answers ?? rec.questions.map(q => ({ id: q.id, selected: [] })),
      })
    }
    return true
  }

  /** Remove a waiting/continued question without resolving a foreground wait with answers. */
  _dropQuestion(rec, outcome, resolvedBy) {
    if (rec.settled) return false
    rec.settled = true
    rec.outcome = outcome
    rec.resolvedBy = resolvedBy
    rec.resolvedAt = this.now()
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null }
    if (rec.signal && rec.abort) rec.signal.removeEventListener('abort', rec.abort)
    rec.abort = null
    this.pendingQuestions.delete(rec.questionId)
    const reject = rec.reject
    rec.reject = null
    rec.resolve = null
    if (reject) {
      const reason = Object.assign(new Error('ask_user_question was cancelled before the user answered'), { name: 'UserQuestionError', code: 'ASK_ABORTED' })
      try { reject(reason) } catch {}
    }
    this.events.broadcastEphemeral(rec.sessionId, {
      type: 'question.resolved', questionId: rec.questionId, sessionId: rec.sessionId,
      outcome, resolvedBy, resolvedAt: rec.resolvedAt,
    }, rec.ownerDeviceId)
    return true
  }

  async answerQuestion(deviceId, params = {}) {
    if (typeof params.sessionId !== 'string' || typeof params.questionId !== 'string' || !Array.isArray(params.answers)) {
      throw new BoostError('request/validation_failed', 'sessionId, questionId and answers are required')
    }
    const rec = this.questionRecords.get(params.questionId)
    if (!rec || rec.sessionId !== params.sessionId) throw new BoostError('question/not_found', 'question request not found')
    if (rec.ownerDeviceId !== deviceId) {
      if (rec.settled) throw new BoostError('question/already_resolved', 'question already resolved')
      throw new BoostError('question/not_owned', 'question belongs to another answerer')
    }
    if (rec.settled) throw new BoostError('question/already_resolved', 'question already resolved')
    const byId = new Map()
    for (const answer of params.answers) {
      if (!answer || typeof answer.id !== 'string' || byId.has(answer.id)
        || !Array.isArray(answer.selected) || answer.selected.some(x => typeof x !== 'string')
        || (answer.custom !== undefined && typeof answer.custom !== 'string')) {
        throw new BoostError('request/validation_failed', 'answers must name each question once with string selections')
      }
      byId.set(answer.id, answer)
    }
    if (byId.size !== rec.questions.length) {
      throw new BoostError('request/validation_failed', 'answers must name each question exactly once')
    }
    const answers = []
    for (const q of rec.questions) {
      const answer = byId.get(q.id)
      if (!answer) throw new BoostError('request/validation_failed', 'missing answer for a question')
      const allowed = new Set((q.options ?? []).map(o => o.label))
      if (answer.selected.length > 1 && q.multiSelect !== true) {
        throw new BoostError('request/validation_failed', 'this question accepts one selection')
      }
      if (answer.selected.some(label => !allowed.has(label))) {
        throw new BoostError('request/validation_failed', 'selected option is not offered by the question')
      }
      const custom = typeof answer.custom === 'string' ? answer.custom.slice(0, 4096) : ''
      if (answer.selected.length === 0 && !custom.trim()) {
        throw new BoostError('request/validation_failed', 'choose an option or provide custom text')
      }
      answers.push({
        id: q.id, selected: [...new Set(answer.selected)].slice(0, 64),
        ...(custom ? { custom } : {}),
      })
    }
    if (rec.phase === 'continued') {
      // The timed foreground wait is over; deliver the late answer through the
      // user-questions service so DSH steers it into the agent as a reply.
      let delivered = false
      try {
        const service = typeof this.getUserQuestions === 'function' ? this.getUserQuestions() : null
        if (service && typeof service.answer === 'function' && rec.agent && rec.wait?.callId) {
          delivered = service.answer(rec.agent, rec.wait.callId, { answers }) === true
        }
      } catch {}
      if (!delivered) {
        this._dropQuestion(rec, 'expired', 'system')
        throw new BoostError('question/not_found', 'question is no longer answerable')
      }
      this._settleQuestion(rec, 'answered', 'device')
      return { questionId: rec.questionId, answered: true }
    }
    this._settleQuestion(rec, 'answered', 'device', answers)
    return { questionId: rec.questionId, answered: true }
  }

  runtimeView(sessionId, deviceId, state) {
    const now = this.now()
    const pending = [...this.pending.values()]
      .filter(p => p.sessionId === sessionId && p.ownerDeviceId === deviceId)
      .sort((a, b) => a.requestedAt - b.requestedAt || (a.approvalId < b.approvalId ? -1 : a.approvalId > b.approvalId ? 1 : 0))
      .map(p => this.publicApproval(p))
    const recentAll = this.recent.get(deviceId) ?? []
    const recent = recentAll.filter(r => r.sessionId === sessionId && r.resolvedAt >= now - 10 * 60_000)
    return {
      active: !!state?.active,
      running: !!state?.running,
      waitingForInput: this.hasPending(sessionId)
        || (Array.isArray(state?.pendingInput) ? state.pendingInput.length > 0 : !!state?.waitingForInput),
      approvalOwner: this.ownerFor(sessionId),
      pendingApprovals: pending,
      recentApprovalOutcomes: recent.map(r => ({ ...r })),
      queue: queueView(state),
      pendingQuestions: [...this.pendingQuestions.values()]
        .filter(q => q.sessionId === sessionId && q.ownerDeviceId === deviceId)
        .sort((a, b) => a.requestedAt - b.requestedAt || (a.questionId < b.questionId ? -1 : 1))
        .map(q => this.publicQuestion(q)),
    }
  }

  revokeDevice(deviceId) {
    for (const rec of [...this.pending.values()]) {
      if (rec.ownerDeviceId === deviceId) this._settle(rec, 'unavailable', 'revoked')
    }
    for (const rec of [...this.pendingQuestions.values()]) {
      if (rec.ownerDeviceId !== deviceId) continue
      if (rec.phase === 'waiting' && !rec.wait?.timed) this._settleQuestion(rec, 'cancelled', 'revoked')
      else this._dropQuestion(rec, 'cancelled', 'revoked')
    }
    for (const [sessionId, owner] of this.owners) {
      if (owner.mode === 'remote' && owner.deviceId === deviceId) this.owners.set(sessionId, { mode: 'desktop' })
    }
  }

  shutdown() {
    for (const rec of [...this.pending.values()]) this._settle(rec, 'unavailable', 'system')
    for (const rec of [...this.pendingQuestions.values()]) {
      if (rec.phase === 'waiting' && !rec.wait?.timed) this._settleQuestion(rec, 'cancelled', 'system')
      else this._dropQuestion(rec, 'cancelled', 'system')
    }
  }
}
