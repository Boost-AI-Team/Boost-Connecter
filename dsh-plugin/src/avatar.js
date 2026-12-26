/**
 * Windows account picture (the avatar the user chose for their Windows
 * account). Phones show it on the paired-computer card instead of a letter
 * when it is available. Everything here is best effort: no picture, an
 * unsupported platform or a failing helper must simply mean "no avatar".
 */
import fsp from 'node:fs/promises'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const REGISTRY_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AccountPicture\\Users'
const MAX_AVATAR_BYTES = 512 * 1024
// Sizes Windows writes for an account picture. 192px is a good trade-off
// between sharpness on a phone card and the size of every health response.
const PREFERRED = ['Image192', 'Image240', 'Image208', 'Image96', 'Image64', 'Image48', 'Image40', 'Image32']

function defaultRun(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/** `whoami /user /fo csv /nh` → "machine\\user","S-1-5-21-..." */
export function parseWhoamiSid(text) {
  const raw = String(text ?? '')
  const quoted = /"(S-\d(?:-\d+)+)"/.exec(raw)
  if (quoted) return quoted[1]
  const bare = /\b(S-\d(?:-\d+)+)\b/.exec(raw)
  return bare ? bare[1] : null
}

/** Parse `reg query <AccountPicture key>` output into { valueName: path }. */
export function parseAccountPictureRegistry(text) {
  const values = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_SZ\s+(.+?)\s*$/.exec(line)
    if (m) values[m[1]] = m[2]
  }
  return values
}

/** Recognise the image formats Android's BitmapFactory decodes reliably. */
export function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** Candidate picture paths, best first. Default Windows user pictures are not personal. */
export function rankAccountPictures(values) {
  const entries = Object.entries(values ?? {}).filter(([name, file]) => {
    if (!/^Image\d+$/.test(name) || typeof file !== 'string' || !file) return false
    if (!/\.(png|jpe?g|webp)$/i.test(file)) return false
    if (/microsoft[\\/]user account pictures/i.test(file)) return false
    return true
  })
  const rank = entry => {
    const i = PREFERRED.indexOf(entry[0])
    return i >= 0 ? i : PREFERRED.length + 1
  }
  entries.sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    // Unknown ImageN names: smallest sufficient one first, largest last.
    return (Number(a[0].slice(5)) || 0) - (Number(b[0].slice(5)) || 0)
  })
  return entries.map(([, file]) => file)
}

/**
 * Read the current user's Windows account picture (best effort).
 * Returns { dataUrl, version } or null. `run`/`readFile` are injectable for tests.
 */
export async function readWindowsAccountPicture({ run = defaultRun, readFile = fsp.readFile } = {}) {
  let who = ''
  try { who = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']) } catch { return null }
  const sid = parseWhoamiSid(who)
  if (!sid) return null
  let registry = ''
  try { registry = run('reg.exe', ['query', `${REGISTRY_KEY}\\${sid}`]) } catch { return null }
  const values = parseAccountPictureRegistry(registry)
  for (const file of rankAccountPictures(values)) {
    let buf
    try { buf = await readFile(file) } catch { continue }
    if (!buf || buf.length < 12 || buf.length > MAX_AVATAR_BYTES) continue
    const mime = sniffImageMime(buf)
    if (!mime) continue
    return {
      version: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
    }
  }
  return null
}

/**
 * Cached avatar provider for the LAN health RPC. Refreshes at most every
 * `ttlMs` so changing the Windows account picture shows up without polling
 * the filesystem on every health call.
 */
export function createAccountAvatar({
  platform = process.platform,
  ttlMs = 20_000,
  failureTtlMs = 5_000,
  now = Date.now,
  read = () => readWindowsAccountPicture(),
} = {}) {
  if (platform !== 'win32') return { get: async () => null, invalidate() {} }
  let cached = null
  let checkedAt = -Infinity
  return {
    async get() {
      const t = now()
      const ttl = cached ? ttlMs : failureTtlMs
      if (t - checkedAt < ttl) return cached
      try { cached = await read() } catch { cached = null }
      checkedAt = t
      return cached
    },
    invalidate() { checkedAt = -Infinity },
  }
}
