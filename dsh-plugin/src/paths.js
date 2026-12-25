import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { BoostError } from './errors.js'

const WINDOWS = process.platform === 'win32'
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const PERCENT_TRAVERSAL = /%(?:2e|2f|5c)/i

export function compareCodePoints(a, b) {
  const ai = a[Symbol.iterator](), bi = b[Symbol.iterator]()
  for (;;) {
    const x = ai.next(), y = bi.next()
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1
    const xc = x.value.codePointAt(0), yc = y.value.codePointAt(0)
    if (xc !== yc) return xc < yc ? -1 : 1
  }
}

/**
 * Validate a wire path without normalizing it. Anything ambiguous is rejected
 * instead of being silently repaired; this is security baseline 6's lexical half.
 */
export function validateWirePath(value, { allowEmpty = false, windows = WINDOWS } = {}) {
  if (typeof value !== 'string') throw new BoostError('workspace/invalid_path', 'path must be a string')
  if (value === '') {
    if (allowEmpty) return []
    throw new BoostError('workspace/invalid_path', 'path must not be empty')
  }
  if (value.length > 1024 || Buffer.byteLength(value, 'utf8') > 1024) {
    throw new BoostError('workspace/invalid_path', 'path is too long')
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || value.includes('\\')) {
    throw new BoostError('workspace/invalid_path', 'path must be relative and use single forward slashes')
  }
  if (/[\u0000-\u001f]/.test(value)) throw new BoostError('workspace/invalid_path', 'path contains a control character')
  if (PERCENT_TRAVERSAL.test(value)) throw new BoostError('workspace/invalid_path', 'encoded path traversal is not accepted')
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new BoostError('workspace/invalid_path', 'path contains an empty or relative segment')
    }
    if (Buffer.byteLength(segment, 'utf8') > 255) throw new BoostError('workspace/invalid_path', 'path segment is too long')
    if (windows) {
      if (/[:<>"|?*]/.test(segment) || /[. ]$/.test(segment) || RESERVED.test(segment)) {
        throw new BoostError('workspace/invalid_path', 'path contains a name forbidden on Windows')
      }
    }
  }
  return segments
}

export function isWithin(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

export function etagFromStats(stats) {
  const big = typeof stats.ino === 'bigint' ? stats : null
  const input = big
    ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`
    : `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`
  return `"bc1-${crypto.createHash('sha256').update(input).digest('base64url').slice(0, 20)}"`
}

async function lstatOrNull(target) {
  try { return await fsp.lstat(target, { bigint: true }) } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
    throw e
  }
}

export async function lstatBig(target) {
  return lstatOrNull(target)
}

export async function statBig(target) {
  return fsp.stat(target, { bigint: true })
}

export class Workspaces {
  constructor(roots, { fs = fsp } = {}) {
    this.roots = roots
    this.fs = fs
    this.byId = new Map(roots.map(r => [r.rootId, r]))
  }

  /**
   * Build the stable root catalogue. Paths never leave this class; wire
   * responses only contain rootId and label.
   */
  static async create(rootPaths, { fs = fsp } = {}) {
    const roots = []
    const labels = new Map()
    const used = new Set()
    for (const raw of rootPaths ?? []) {
      if (typeof raw !== 'string' || !raw) continue
      let real
      try { real = await fs.realpath(raw) } catch { continue }
      try { if (!(await fs.stat(real)).isDirectory()) continue } catch { continue }
      const rootId = `r_${crypto.createHash('sha256').update(real).digest('hex').slice(0, 8)}`
      if (used.has(rootId)) continue
      used.add(rootId)
      const base = path.basename(real) || 'workspace'
      const n = (labels.get(base) ?? 0) + 1
      labels.set(base, n)
      roots.push({ rootId, label: n === 1 ? base : `${base} (${n})`, rootReal: real })
    }
    return new Workspaces(roots, { fs })
  }

  list() { return this.roots.map(({ rootId, label }) => ({ rootId, label })) }
  get(rootId) {
    const root = this.byId.get(rootId)
    if (!root) throw new BoostError('workspace/root_not_found', 'workspace root not found')
    return root
  }

  _segments(root, wirePath, opts = {}) {
    validateWirePath(wirePath, opts)
    return wirePath === '' ? [] : wirePath.split('/')
  }

  /** Candidate computed lexically inside the cached real root. */
  candidate(root, segments) {
    const candidate = path.resolve(root.rootReal, ...segments)
    if (!isWithin(root.rootReal, candidate)) {
      throw new BoostError('workspace/path_forbidden', 'path escapes the workspace root')
    }
    return candidate
  }

  async realInside(root, target, allowMissing = false) {
    let real
    try { real = await this.fs.realpath(target) } catch (e) {
      if (allowMissing && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new BoostError('workspace/path_not_found', 'path not found')
      if (e.code === 'EACCES' || e.code === 'EPERM') throw new BoostError('workspace/path_forbidden', 'path is not accessible')
      throw e
    }
    if (!isWithin(root.rootReal, real)) throw new BoostError('workspace/path_forbidden', 'path resolves outside the workspace root')
    return real
  }

  /** Resolve an existing read target (final or ancestor symlinks must stay inside). */
  async readTarget(root, wirePath, { allowRoot = false } = {}) {
    const segments = this._segments(root, wirePath, { allowEmpty: allowRoot })
    if (segments.length === 0) {
      return { root, wirePath: '', real: root.rootReal, lexical: root.rootReal }
    }
    const lexical = this.candidate(root, segments)
    const real = await this.realInside(root, lexical, true)
    if (real === null) throw new BoostError('workspace/path_not_found', 'path not found')
    return { root, wirePath, real, lexical }
  }

  /** Resolve the existing parent directory and the final, not-followed basename. */
  async parentTarget(root, wirePath) {
    const segments = this._segments(root, wirePath)
    const base = segments.at(-1)
    const parentLexical = this.candidate(root, segments.slice(0, -1))
    const parentReal = await this.realInside(root, parentLexical, true)
    if (parentReal === null) throw new BoostError('workspace/path_not_found', 'parent directory not found')
    let parentStat
    try { parentStat = await this.fs.stat(parentReal) } catch { throw new BoostError('workspace/path_not_found', 'parent directory not found') }
    if (!parentStat.isDirectory()) throw new BoostError('workspace/not_directory', 'parent is not a directory')
    return {
      root, wirePath, segments, base, parentReal,
      parentWire: segments.slice(0, -1).join('/'),
      target: path.join(parentReal, base),
    }
  }

  /**
   * Check a not-yet-existing path's deepest existing ancestor, so a missing
   * parent cannot be used to jump through an out-of-root ancestor symlink.
   */
  async assertMissingAncestors(root, segments) {
    for (let i = segments.length; i >= 0; i--) {
      const target = this.candidate(root, segments.slice(0, i))
      const st = await lstatOrNull(target)
      if (st === null) continue
      const real = await this.realInside(root, target, true)
      if (real === null) continue
      if (i < segments.length) {
        try { if (!(await this.fs.stat(real)).isDirectory()) throw new BoostError('workspace/not_directory', 'an ancestor is not a directory') } catch (e) {
          if (e instanceof BoostError) throw e
          throw new BoostError('workspace/path_not_found', 'an ancestor is missing')
        }
      }
      return { real, existingSegments: i }
    }
    return { real: root.rootReal, existingSegments: 0 }
  }

  async createTarget(root, wirePath) {
    const p = await this.parentTarget(root, wirePath)
    let st
    try { st = await this.fs.lstat(p.target, { bigint: true }) } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    if (st) {
      if (st.isSymbolicLink()) throw new BoostError('workspace/symlink_not_allowed', 'refusing to write through a symbolic link')
      if (st.isDirectory()) throw new BoostError('workspace/is_directory', 'target is a directory')
      if (!st.isFile()) throw new BoostError('workspace/path_forbidden', 'target is not a regular file')
    }
    return { ...p, exists: Boolean(st), stat: st ?? null }
  }

  async listDirectory(root, wirePath) {
    const t = await this.readTarget(root, wirePath, { allowRoot: true })
    let st
    try { st = await this.fs.stat(t.real) } catch { throw new BoostError('workspace/path_not_found', 'path not found') }
    if (!st.isDirectory()) throw new BoostError('workspace/not_directory', 'path is not a directory')
    const dirents = await this.fs.readdir(t.real, { withFileTypes: true })
    const entries = []
    for (const dirent of dirents) {
      if (dirent.name === '.' || dirent.name === '..') continue
      const full = path.join(t.real, dirent.name)
      let lst
      try { lst = await this.fs.lstat(full, { bigint: true }) } catch { continue }
      if (lst.isSymbolicLink()) continue
      if (!lst.isDirectory() && !lst.isFile()) continue
      const rel = t.wirePath ? `${t.wirePath}/${dirent.name}` : dirent.name
      if (lst.isDirectory()) {
        entries.push({ name: dirent.name, path: rel, type: 'dir', mtimeMs: Number(lst.mtimeMs) })
      } else {
        entries.push({
          name: dirent.name, path: rel, type: 'file', size: Number(lst.size),
          mtimeMs: Number(lst.mtimeMs), etag: etagFromStats(lst),
        })
      }
    }
    entries.sort((a, b) => (a.type === b.type ? compareCodePoints(a.name, b.name) : a.type === 'dir' ? -1 : 1))
    return { ...t, entries }
  }
}

export function pathErrorFromFs(error) {
  if (error instanceof BoostError) return error
  const code = error?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return new BoostError('workspace/path_not_found', 'path not found')
  if (code === 'EACCES' || code === 'EPERM') return new BoostError('workspace/path_forbidden', 'path is not accessible')
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return new BoostError('workspace/already_exists', 'target already exists')
  if (code === 'ENOSPC') return new BoostError('server/internal', 'storage is full')
  return error
}
