import crypto from 'node:crypto'

export const PERMANENT_RE = /^dsh1\.([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{96})$/
export const PAIR_RE = /^dshp1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{96})$/
export const CONTROL_RE = /^dshc1\.([A-Za-z0-9_-]{96})$/
export const VERIFY_RE = /^dshv1\.([0-9a-f-]{36})\.(\d{6})$/
export const INIT_RE = /^dshinit\.([0-9a-f-]{36})$/
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const PAIR_ID_RE = /^[A-Za-z0-9_-]{16}$/
export const TRANSFER_ID_RE = /^(?:dl|upl)_[A-Za-z0-9_-]{22}$/

export function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function hashToken(token) {
  return sha256Hex(Buffer.from(token, 'utf8'))
}

/** Hash both sides so equal-length timingSafeEqual is always used, including for unknown ids. */
export function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest()
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest()
  return crypto.timingSafeEqual(ha, hb)
}

export function newPermanentToken(secretBytes) {
  const tokenId = b64url(crypto.randomBytes(9))
  const secret = b64url(secretBytes ?? crypto.randomBytes(72))
  const token = `dsh1.${tokenId}.${secret}`
  return { token, tokenId, tokenHash: hashToken(token) }
}

export function newPairTicket(pairId) {
  const token = `dshp1.${pairId}.${b64url(crypto.randomBytes(72))}`
  return { token, tokenHash: hashToken(token) }
}

export function newControlToken() {
  return `dshc1.${b64url(crypto.randomBytes(72))}`
}

export function newPairId() {
  return b64url(crypto.randomBytes(12))
}

export function newTransferId(prefix) {
  return `${prefix}_${b64url(crypto.randomBytes(16))}`
}

export function newApprovalId() {
  return `apr_${b64url(crypto.randomBytes(16))}`
}

export function computeSas(pairId, pairingToken) {
  const digest = crypto.createHash('sha256')
    .update('dsh-boost-pair-v1', 'utf8').update(Buffer.from([0]))
    .update(pairId, 'utf8').update(Buffer.from([0]))
    .update(pairingToken, 'utf8').digest()
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

export function tokenScope(token) {
  if (typeof token !== 'string') return 'malformed'
  if (PERMANENT_RE.test(token)) return 'permanent'
  if (PAIR_RE.test(token)) return 'pair'
  if (CONTROL_RE.test(token)) return 'control'
  if (VERIFY_RE.test(token)) return 'verification'
  if (INIT_RE.test(token)) return 'initiation'
  return 'malformed'
}

export function verificationToken(hubId, code) {
  return `dshv1.${hubId}.${code}`
}

export function parseBearer(header) {
  if (header === undefined) return { missing: true }
  if (typeof header !== 'string') return { invalid: true }
  const match = /^Bearer ([^\s]+)$/i.exec(header)
  if (!match) return { invalid: true }
  return { token: match[1] }
}

export function parseCursor(cursor) {
  if (typeof cursor !== 'string') return null
  const m = /^(ep_[A-Za-z0-9_-]{16}):(\d+)$/.exec(cursor)
  if (!m) return null
  const seq = Number(m[2])
  if (!Number.isSafeInteger(seq)) return null
  return { epoch: m[1], seq }
}

export function newEpoch() {
  return `ep_${b64url(crypto.randomBytes(12))}`
}
