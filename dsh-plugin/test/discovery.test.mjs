import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Runtime } from '../index.js'
import { buildRecords, parseQuestions, buildDnsResponse, encodeName, decodeName } from '../src/mdns-dns.js'
import { lanAddresses } from '../src/discovery.js'
import { FakeDsh, tempDir, closeRuntime } from './helpers.mjs'

test('UDP discovery answers only well-formed nonce requests with metadata-only announce', async t => {
  const base = await tempDir()
  const runtime = new Runtime(new FakeDsh().ctx, {
    lanPort: 0, controlPort: 0, workspaceRoots: [base], dataDir: path.join(base, 'data'),
    discovery: true, udpDiscovery: true, mdns: false, hubName: 'Discover Hub', noAvatar: true,
  })
  await runtime.start()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const port = runtime.lan.port
  const client = dgram.createSocket('udp4')
  await new Promise(r => client.bind(0, '127.0.0.1', r))
  t.after(() => { try { client.close() } catch {} })
  const nonce = 'MDEyMzQ1Njc4OWFiY2RlZg'
  const replies = []
  client.on('message', (msg, rinfo) => replies.push({ msg, rinfo }))
  await new Promise(r => client.send(Buffer.from(JSON.stringify({ v: 1, t: 'dsh.discover', nonce })), port, '127.0.0.1', r))
  const deadline = Date.now() + 2000
  while (replies.length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
  assert.equal(replies.length, 1)
  assert.ok(replies[0].msg.length <= 1024)
  const announce = JSON.parse(replies[0].msg.toString())
  assert.deepEqual(Object.keys(announce).sort(), ['deviceId', 'name', 'nonce', 'port', 't', 'v', 'version'])
  assert.equal(announce.v, 1); assert.equal(announce.t, 'dsh.announce'); assert.equal(announce.nonce, nonce)
  assert.equal(announce.port, port); assert.equal(announce.deviceId, runtime.store.data.hub.deviceId)
  assert.equal(announce.name, 'Discover Hub'); assert.equal(announce.version, '0.1.0')
  assert.equal(JSON.stringify(announce).includes('28814'), false)
  assert.equal(JSON.stringify(announce).includes('dsh1.'), false)
  // malformed packet is ignored
  await new Promise(r => client.send(Buffer.from('{"v":1,"t":"dsh.discover","nonce":"x"}'), port, '127.0.0.1', r))
  await new Promise(r => setTimeout(r, 120))
  assert.equal(replies.length, 1)
})

test('mDNS records carry only the three TXT keys, SRV data port and TTL 120', () => {
  const txt = { deviceId: '0f3f6e8e-6a0c-4b8c-9d1e-7b2f4a6c8d10', name: 'DESKTOP-DEV', version: '0.1.0' }
  const records = buildRecords({
    typeName: '_dsh-remote._tcp.local', instanceName: 'DESKTOP-DEV._dsh-remote._tcp.local',
    hostName: '0f3f6e8e.local', port: 18396, txt, addresses: ['192.168.1.23'], ttl: 120,
  })
  assert.equal(records.length, 4)
  const packet = buildDnsResponse(0, records)
  assert.equal(packet.readUInt16BE(0), 0)
  assert.equal(packet.readUInt16BE(2) & 0x8000, 0x8000)
  assert.equal(packet.readUInt16BE(6), 4)
  // Parse our own answer records without compression and inspect type/TTL/TXT.
  let pos = 12
  const types = [], ttls = []
  for (let i = 0; i < 4; i++) {
    const name = decodeName(packet, pos); pos = name.next
    const type = packet.readUInt16BE(pos); const ttl = packet.readUInt32BE(pos + 4); const len = packet.readUInt16BE(pos + 8)
    pos += 10
    types.push(type); ttls.push(ttl)
    if (type === 33) assert.equal(packet.readUInt16BE(pos + 4), 18396)
    if (type === 16) {
      const rdata = packet.subarray(pos, pos + len)
      const strings = []; let p = 0
      while (p < rdata.length) { const l = rdata[p]; strings.push(rdata.subarray(p + 1, p + 1 + l).toString()); p += 1 + l }
      assert.deepEqual(strings.map(s => s.split('=')[0]), ['deviceId', 'name', 'version'])
      assert.ok(strings.join('').length < 400)
      assert.equal(strings.join('|').includes('dsh1.'), false)
      assert.equal(strings.join('|').includes('28814'), false)
    }
    pos += len
  }
  assert.deepEqual(types, [12, 33, 16, 1])
  assert.deepEqual(ttls, [120, 120, 120, 120])
  // A query parses and exposes the exact service type.
  const q = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), encodeName('_dsh-remote._tcp.local'), Buffer.from([0, 12, 0, 1])])
  const parsed = parseQuestions(q)
  assert.equal(parsed.questions[0].name, '_dsh-remote._tcp.local'); assert.equal(parsed.questions[0].type, 12)
  for (const a of lanAddresses()) {
    assert.match(a, /^\d+\.\d+\.\d+\.\d+$/); assert.equal(a.startsWith('127.'), false); assert.equal(a.startsWith('169.254.'), false)
  }
})
