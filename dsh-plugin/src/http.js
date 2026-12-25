import { BoostError, errorEnvelope } from './errors.js'

export function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent || res.writableEnded) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(body)
}

export function sendError(res, requestId, error, headers = {}) {
  const e = error instanceof BoostError ? error : new BoostError('server/internal', 'internal server error')
  const extra = { ...headers, ...(e.headers ?? {}) }
  const payload = errorEnvelope(requestId, e)
  if (e.status === 401) {
    extra['WWW-Authenticate'] = 'Bearer realm="boost-connecter"'
  }
  if (e.status === 426) extra['X-Boost-Protocol'] = '1'
  sendJson(res, e.status, payload, extra)
}

/** Read at most `limit` bytes; an oversized body is fully drained without buffering it. */
export function readBody(req, limit = 1_048_576) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    let tooLarge = Number.isFinite(declared) && declared > limit
    if (tooLarge) req.resume()
    const chunks = []
    let total = 0
    let done = false
    const finish = err => {
      if (done) return
      done = true
      if (err) reject(err)
      else if (tooLarge) reject(new BoostError('request/too_large', 'request body is too large'))
      else resolve(Buffer.concat(chunks, total))
    }
    req.on('data', chunk => {
      total += chunk.length
      if (total > limit) { tooLarge = true; chunks.length = 0; return }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => finish())
    req.on('error', err => finish(err))
    req.on('aborted', () => finish(new BoostError('request/malformed', 'request was aborted')))
  })
}

export function isJsonType(header) {
  return typeof header === 'string' && header.split(';')[0].trim().toLowerCase() === 'application/json'
}

export function isOctetType(header) {
  return typeof header === 'string' && header.split(';')[0].trim().toLowerCase() === 'application/octet-stream'
}

export function parseJsonObject(buf) {
  let obj
  try { obj = JSON.parse(buf.toString('utf8')) } catch { throw new BoostError('request/malformed', 'request body must be valid JSON') }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new BoostError('request/malformed', 'request body must be a JSON object')
  }
  return obj
}

export async function readJsonRequest(req, limit) {
  if (!isJsonType(req.headers['content-type'])) {
    req.resume()
    throw new BoostError('request/unsupported_media_type', 'Content-Type must be application/json')
  }
  return parseJsonObject(await readBody(req, limit))
}
