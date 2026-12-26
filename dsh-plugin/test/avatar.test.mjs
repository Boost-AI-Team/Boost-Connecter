import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  parseWhoamiSid, parseAccountPictureRegistry, rankAccountPictures, sniffImageMime,
  readWindowsAccountPicture, createAccountAvatar,
} from '../src/avatar.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])

const WHOAMI = '"sadli-pc\\sadli","S-1-5-21-1479188660-3371661183-1927189117-1001"\r\n'
const REG = [
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AccountPicture\\Users\\S-1-5-21-1',
  '    Image32    REG_SZ    C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image32.jpg',
  '    Image240    REG_SZ    C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image240.jpg',
  '    Image192    REG_SZ    C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image192.jpg',
  '',
].join('\r\n')

test('whoami output → SID', () => {
  assert.equal(parseWhoamiSid(WHOAMI), 'S-1-5-21-1479188660-3371661183-1927189117-1001')
  assert.equal(parseWhoamiSid('S-1-5-18'), 'S-1-5-18')
  assert.equal(parseWhoamiSid('garbage'), null)
})

test('account picture registry parsing and ranking', () => {
  const values = parseAccountPictureRegistry(REG)
  assert.equal(values.Image192, 'C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image192.jpg')
  assert.equal(values.Image240.endsWith('Image240.jpg'), true)
  const ranked = rankAccountPictures(values)
  assert.equal(ranked[0], values.Image192)
  assert.equal(ranked[1], values.Image240)
  assert.equal(ranked[2], values.Image32)
  // Default Windows pictures are not a personal avatar; non-images are skipped.
  assert.deepEqual(rankAccountPictures({
    Image192: 'C:\\ProgramData\\Microsoft\\User Account Pictures\\user-192.png',
    Image240: 'C:\\Users\\Public\\AccountPictures\\x\\Image240.jpg',
    Image96: 'C:\\Users\\Public\\AccountPictures\\x\\Image96.bmp',
    Other: 'C:\\Users\\Public\\AccountPictures\\x\\secret.txt',
  }), ['C:\\Users\\Public\\AccountPictures\\x\\Image240.jpg'])
  assert.deepEqual(rankAccountPictures({}), [])
  assert.deepEqual(rankAccountPictures(null), [])
})

test('image sniffing', () => {
  assert.equal(sniffImageMime(PNG), 'image/png')
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg')
  assert.equal(sniffImageMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'ascii')), 'image/webp')
  assert.equal(sniffImageMime(Buffer.from('<svg></svg>')), null)
  assert.equal(sniffImageMime(Buffer.alloc(0)), null)
})

test('readWindowsAccountPicture reads the best registry picture and falls back on bad files', async () => {
  const calls = []
  const run = (file, args) => {
    calls.push([file, args])
    if (file === 'whoami.exe') return WHOAMI
    if (file === 'reg.exe') return REG
    throw new Error('unexpected ' + file)
  }
  const buffers = {
    'C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image192.jpg': Buffer.from('not an image'),
    'C:\\Users\\Public\\AccountPictures\\S-1-5-21-1\\{G}-Image240.jpg': PNG,
  }
  const pic = await readWindowsAccountPicture({ run, readFile: async p => buffers[p] })
  assert.equal(pic.dataUrl, 'data:image/png;base64,' + PNG.toString('base64'))
  assert.equal(pic.version, crypto.createHash('sha256').update(PNG).digest('hex').slice(0, 16))
  assert.equal(calls[1][1][0], 'query')
  assert.match(calls[1][1][1], /AccountPicture\\Users\\S-1-5-21-1479188660-3371661183-1927189117-1001$/)

  // Nothing readable → null, never an exception.
  assert.equal(await readWindowsAccountPicture({ run, readFile: async () => { throw new Error('ENOENT') } }), null)
  assert.equal(await readWindowsAccountPicture({ run: () => { throw new Error('whoami missing') }, readFile: async () => PNG }), null)
})

test('createAccountAvatar caches, expires, invalidates and is a no-op on other platforms', async () => {
  let clock = 1000
  let reads = 0
  let current = PNG
  const provider = createAccountAvatar({
    platform: 'win32', now: () => clock, ttlMs: 100, failureTtlMs: 10,
    read: async () => {
      reads++
      const version = crypto.createHash('sha256').update(current).digest('hex').slice(0, 16)
      return { version, dataUrl: 'data:image/png;base64,' + current.toString('base64') }
    },
  })
  const first = await provider.get()
  assert.equal(reads, 1)
  assert.equal((await provider.get()).version, first.version)
  assert.equal(reads, 1)
  clock += 150
  current = Buffer.concat([PNG, Buffer.from([1])])
  const second = await provider.get()
  assert.equal(reads, 2)
  assert.notEqual(second.version, first.version)
  current = Buffer.concat([PNG, Buffer.from([2])])
  provider.invalidate()
  assert.notEqual((await provider.get()).version, second.version)

  const other = createAccountAvatar({ platform: 'linux', read: async () => { throw new Error('must not read') } })
  assert.equal(await other.get(), null)

  // A failing read degrades to "no avatar" and is retried after the failure TTL.
  let fail = true
  let attempts = 0
  const flaky = createAccountAvatar({
    platform: 'win32', now: () => clock, failureTtlMs: 10,
    read: async () => { attempts++; if (fail) throw new Error('boom'); return { version: 'v', dataUrl: 'data:image/png;base64,AA==' } },
  })
  assert.equal(await flaky.get(), null)
  assert.equal(await flaky.get(), null)
  assert.equal(attempts, 1)
  fail = false
  clock += 20
  assert.equal((await flaky.get()).version, 'v')
})
