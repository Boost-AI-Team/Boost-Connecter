import fsp from 'node:fs/promises'
import { BoostError } from './errors.js'
import { validateWirePath, lstatBig, compareCodePoints } from './paths.js'

function decodeCursor(cursor) {
  if (typeof cursor !== 'string') throw new BoostError('request/validation_failed', 'cursor must be a string')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (Number.isInteger(parsed.o) && parsed.o >= 0 && parsed.v === 1) return parsed.o
  } catch {}
  throw new BoostError('request/validation_failed', 'invalid cursor')
}

function limitOf(value, def, max) {
  if (value === undefined || value === null) return def
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new BoostError('request/validation_failed', `limit must be an integer from 1 to ${max}`)
  }
  return value
}

/** Fixed workspace RPC surface: list, delete and rename. Read/write paths stay behind rootId. */
export class WorkspaceRpc {
  constructor(workspaces, { now = Date.now } = {}) {
    this.ws = workspaces
    this.now = now
  }

  /**
   * Phone-facing workspace calls may only address roots that workspace.list
   * advertises. Hidden host roots (r_downloads, r_outbox staging) are resolved
   * internally by the offer/transfer code and must never be reachable here.
   */
  _listedRoot(rootId) {
    if (!this.ws.list().some(r => r.rootId === rootId)) {
      throw new BoostError('workspace/root_not_found', 'workspace root not found')
    }
    return this.ws.get(rootId)
  }

  async list(params = {}) {
    if (params.rootId === undefined || params.rootId === null) return { roots: this.ws.list() }
    if (typeof params.rootId !== 'string') throw new BoostError('request/validation_failed', 'rootId must be a string')
    const root = this._listedRoot(params.rootId)
    const wirePath = params.path === undefined || params.path === null ? '' : params.path
    validateWirePath(wirePath, { allowEmpty: true })
    const limit = limitOf(params.limit, 100, 500)
    const offset = params.cursor === undefined || params.cursor === null ? 0 : decodeCursor(params.cursor)
    const listing = await this.ws.listDirectory(root, wirePath)
    const entries = listing.entries.slice(offset, offset + limit)
    const nextOffset = offset + entries.length
    const nextCursor = nextOffset < listing.entries.length
      ? Buffer.from(JSON.stringify({ v: 1, o: nextOffset })).toString('base64url') : null
    return { rootId: root.rootId, path: wirePath, entries, nextCursor }
  }

  async delete(params = {}) {
    if (typeof params.rootId !== 'string') throw new BoostError('request/validation_failed', 'rootId is required')
    if (typeof params.path !== 'string') throw new BoostError('request/validation_failed', 'path is required')
    if (params.recursive !== undefined && typeof params.recursive !== 'boolean') {
      throw new BoostError('request/validation_failed', 'recursive must be boolean')
    }
    const recursive = params.recursive === true
    const root = this._listedRoot(params.rootId)
    const wirePath = params.path
    const segments = validateWirePath(wirePath)
    let parent
    try {
      parent = await this.ws.parentTarget(root, wirePath)
    } catch (e) {
      if (e instanceof BoostError && e.code === 'workspace/path_not_found') {
        await this.ws.assertMissingAncestors(root, segments)
        return { deleted: false }
      }
      throw e
    }
    const st = await lstatBig(parent.target)
    if (!st) return { deleted: false }
    if (st.isSymbolicLink()) {
      await fsp.unlink(parent.target)
      return { deleted: true, path: wirePath }
    }
    if (st.isDirectory()) {
      if (!recursive) {
        const children = await fsp.readdir(parent.target)
        if (children.length > 0) throw new BoostError('workspace/not_empty', 'directory is not empty')
        await fsp.rmdir(parent.target)
      } else {
        await fsp.rm(parent.target, { recursive: true, force: false })
      }
    } else if (st.isFile()) {
      await fsp.unlink(parent.target)
    } else {
      throw new BoostError('workspace/path_forbidden', 'target is a special file')
    }
    return { deleted: true, path: wirePath }
  }

  async rename(params = {}) {
    if (typeof params.rootId !== 'string') throw new BoostError('request/validation_failed', 'rootId is required')
    if (typeof params.from !== 'string' || typeof params.to !== 'string') {
      throw new BoostError('request/validation_failed', 'from and to are required')
    }
    if (params.overwrite !== undefined && typeof params.overwrite !== 'boolean') {
      throw new BoostError('request/validation_failed', 'overwrite must be boolean')
    }
    const overwrite = params.overwrite === true
    const root = this._listedRoot(params.rootId)
    const fromSegments = validateWirePath(params.from)
    validateWirePath(params.to)
    const fromP = await this.ws.parentTarget(root, params.from)
    const fromStat = await lstatBig(fromP.target)
    if (!fromStat) throw new BoostError('workspace/path_not_found', 'source path not found')
    if (fromStat.isSymbolicLink()) throw new BoostError('workspace/symlink_not_allowed', 'source is a symbolic link')
    if (!fromStat.isFile() && !fromStat.isDirectory()) throw new BoostError('workspace/path_forbidden', 'source is a special file')
    if (params.from === params.to) return { from: params.from, to: params.to, renamed: false }

    const toP = await this.ws.parentTarget(root, params.to)
    const toStat = await lstatBig(toP.target)
    if (toStat) {
      if (toStat.isSymbolicLink()) throw new BoostError('workspace/symlink_not_allowed', 'target is a symbolic link')
      if (toStat.isDirectory()) throw new BoostError('workspace/is_directory', 'target is a directory')
      if (!toStat.isFile()) throw new BoostError('workspace/path_forbidden', 'target is a special file')
      if (fromStat.isDirectory()) throw new BoostError('workspace/already_exists', 'target already exists')
      if (!overwrite) throw new BoostError('workspace/already_exists', 'target already exists')
    } else if (fromP.parentReal === toP.parentReal && fromP.base.toLowerCase() === toP.base.toLowerCase()
      && process.platform === 'win32' && params.from.toLowerCase() === params.to.toLowerCase()) {
      // Case-only rename on a case-insensitive filesystem is a real move.
      return await this._renameFs(fromP.target, toP.target, params)
    }
    await this._renameFs(fromP.target, toP.target, params)
    return { from: params.from, to: params.to, renamed: true }
  }

  async _renameFs(fromPath, toPath, params) {
    try {
      await fsp.rename(fromPath, toPath)
    } catch (e) {
      if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') throw new BoostError('workspace/already_exists', 'target already exists')
      if (e.code === 'ENOENT') throw new BoostError('workspace/path_not_found', 'source or target parent not found')
      if (e.code === 'EACCES' || e.code === 'EPERM') throw new BoostError('workspace/path_forbidden', 'rename is not permitted')
      throw e
    }
  }
}
