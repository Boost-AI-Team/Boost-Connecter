/**
 * Typed protocol errors. Every wire error is converted to the JSON envelope of
 * PROTOCOL.md section 3.4; internal messages never reach a phone unless they
 * were written here deliberately.
 */
export const ERROR_STATUS = Object.freeze({
  'request/malformed': 400, 'request/validation_failed': 400, 'request/too_large': 413,
  'request/unsupported_media_type': 415, 'request/not_acceptable': 406,
  'request/unknown_method': 404, 'request/method_not_allowed': 405,
  'request/forbidden_origin': 403, 'request/idempotency_conflict': 409,
  'request/rate_limited': 429, 'protocol/unsupported_version': 426,
  'auth/missing_token': 401, 'auth/invalid_token': 401, 'auth/wrong_scope': 401,
  'control/invalid_token': 401, 'control/forbidden': 403, 'control/rate_limited': 429,
  'control/not_found': 404, 'control/invalid_state': 409, 'control/no_lan_address': 409,
  'pair/invalid_ticket': 401, 'pair/not_found': 404, 'pair/already_claimed': 409,
  'pair/invalid_code': 401,
  'pair/already_completed': 409, 'pair/invalid_state': 409, 'pair/rejected': 403,
  'pair/expired': 410, 'pair/cancelled': 410, 'device/not_found': 404,
  'session/not_found': 404, 'session/busy': 409, 'session/preset_unknown': 400,
  'session/model_unavailable': 409,
  'session/queue_item_not_found': 409,
  'question/not_found': 404, 'question/already_resolved': 409, 'question/not_owned': 409,
  'file/offer_not_found': 404, 'file/offer_not_pending': 409, 'file/offer_expired': 410,
  'session/epoch_mismatch': 409, 'approval/not_found': 404, 'approval/not_owned': 403,
  'approval/already_resolved': 409,
  'workspace/root_not_found': 404, 'workspace/invalid_path': 400,
  'workspace/path_not_found': 404, 'workspace/path_forbidden': 403,
  'workspace/symlink_not_allowed': 403, 'workspace/not_directory': 409,
  'workspace/is_directory': 409, 'workspace/already_exists': 409,
  'workspace/not_empty': 409, 'workspace/too_large': 413,
  'transfer/not_found': 404, 'transfer/expired': 410, 'transfer/source_changed': 412,
  'transfer/invalid_range': 400, 'transfer/range_not_satisfiable': 416,
  'transfer/offset_mismatch': 409, 'transfer/size_mismatch': 409,
  'transfer/checksum_mismatch': 409, 'transfer/incomplete': 409,
  'transfer/state_conflict': 409,
  'server/internal': 500, 'server/busy': 503, 'server/draining': 503,
  'server/not_ready': 503, 'server/too_many_streams': 429,
})

const RETRYABLE = new Set([
  'request/rate_limited', 'control/rate_limited', 'session/busy', 'server/internal',
  'server/busy', 'server/draining', 'server/not_ready', 'server/too_many_streams',
])

export class BoostError extends Error {
  constructor(code, message = code, details, options = {}) {
    super(message)
    this.name = 'BoostError'
    this.code = code
    this.status = options.status ?? ERROR_STATUS[code] ?? 500
    this.retryable = options.retryable ?? RETRYABLE.has(code)
    if (details !== undefined) this.details = details
    if (options.headers) this.headers = options.headers
  }
}

export function fail(code, message, details, options) {
  throw new BoostError(code, message, details, options)
}

export function errorEnvelope(requestId, error) {
  const e = error instanceof BoostError ? error : new BoostError('server/internal', 'internal server error')
  const out = { ok: false, requestId, error: { code: e.code, message: e.message, retryable: e.retryable } }
  if (e.details !== undefined) out.error.details = e.details
  return out
}

/** Convert arbitrary DSH/service failures without exposing host paths or stacks. */
export function fromHostError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'session/not-found' || code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
    return new BoostError('session/not_found', 'session not found')
  }
  if (code === 'session/agent-busy' || code === 'session/writer-held') {
    return new BoostError('session/busy', 'session is busy', error?.details?.reason ? { reason: String(error.details.reason).slice(0, 80) } : undefined)
  }
  if (code === 'session/preset-unknown' || code === 'session/preset_unknown') {
    return new BoostError('session/preset_unknown', 'agent preset is not installed')
  }
  return new BoostError('server/internal', 'internal server error')
}
