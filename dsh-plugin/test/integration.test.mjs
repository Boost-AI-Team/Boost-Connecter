import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { Runtime } from '../index.js'
import { computeSas, PERMANENT_RE, PAIR_RE, CONTROL_RE, UUID_RE } from '../src/auth.js'
import {
  FakeDsh, tempDir, httpRequest, control, rpc, rpcHeaders, pairHeaders, pairDevice,
  openSse, sseText, parseSse, waitFor, uuid, closeRuntime,
} from './helpers.mjs'

async function setup(extra = {}, dsh = new FakeDsh()) {
  const base = await tempDir()
  const work = path.join(base, 'work'); const data = path.join(base, 'data')
  await fs.mkdir(work)
  const runtime = new Runtime(dsh.ctx, {
    lanPort: 0, controlPort: 0, workspaceRoots: [work], dataDir: data,
    discovery: false, heartbeatMs: 150, eventRingSize: 4, eventRingTtlMs: 600_000,
    hubName: 'TEST-HUB', noWindowPin: true, noAvatar: true, ...extra,
  })
  await runtime.start()
  return { runtime, dsh, base, work, data }
}

test('pairing, control-plane hardening, token scope and whitelist', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })

  // control health and authentication/Host/Origin behavior
  let r = await control(runtime, 'GET', '/control/health')
  assert.equal(r.status, 200)
  assert.equal(r.json.result.protocol, 1)
  assert.equal(r.json.result.hub.deviceId, runtime.store.data.hub.deviceId)
  assert.equal(r.headers['access-control-allow-origin'], undefined)
  assert.equal(r.headers['cache-control'], 'no-store')
  r = await control(runtime, 'GET', '/control/devices', undefined, { 'X-Boost-Control': 'wrong' })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'control/invalid_token')
  r = await control(runtime, 'GET', '/control/health', undefined, { Host: 'evil.example:28814' })
  assert.equal(r.status, 403); assert.equal(r.json.error.code, 'control/forbidden')
  r = await control(runtime, 'GET', '/control/health', undefined, { Origin: 'http://evil.example' })
  assert.equal(r.status, 403); assert.equal(r.json.error.code, 'control/forbidden')
  r = await control(runtime, 'OPTIONS', '/control/pairings', undefined)
  assert.equal(r.status, 405)

  // create pairing: QR has ticket only, SAS matches appendix formula
  r = await control(runtime, 'POST', '/control/pairings', {})
  assert.equal(r.status, 200)
  const pairing = r.json.result
  assert.equal(pairing.state, 'awaiting_scan')
  assert.ok(pairing.qrSvg.startsWith('<svg'))
  const qr = JSON.parse(pairing.qrPayload)
  assert.equal(qr.v, 1); assert.equal(qr.t, 'dsh.pair'); assert.equal(qr.id, pairing.pairId)
  assert.match(qr.tok, PAIR_RE); assert.equal(qr.tok.split('.')[1], qr.id)
  assert.equal(qr.tok.includes('dsh1.'), false)
  for (const host of qr.hosts) assert.match(host, /^\d+\.\d+\.\d+\.\d+:\d+$/)
  assert.equal(qr.exp, pairing.expiresAt)
  assert.equal(computeSas(pairing.pairId, qr.tok), pairing.sas)
  assert.equal(pairing.sas, computeSas(qr.id, qr.tok))
  // control never exposes the plaintext pairing ticket except in QR payload
  assert.equal(r.json.result.token, undefined)
  assert.equal(pairing.pairingToken, qr.tok)
  assert.equal(pairing.code, pairing.sas)
  assert.deepEqual(pairing.hosts, qr.hosts)

  const deviceId = uuid()
  const device = { deviceId, name: 'Pixel 9', platform: 'android', model: 'Pixel 9', appVersion: '0.1.0', protocolVersion: 1 }
  // v1.1 QR/manual direct connection: the first valid pair/request confirms immediately.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(qr.tok), { pairId: qr.id, device })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.sas, pairing.sas)
  assert.equal(r.json.result.token, undefined)
  // other device cannot claim, same device is idempotent
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(qr.tok), { pairId: qr.id, device: { ...device, deviceId: uuid() } })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'pair/already_claimed')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(qr.tok), { pairId: qr.id, device })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed')
  // Token is only retrievable from pair/status; control plane never contains it.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(qr.tok), { pairId: qr.id })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed'); assert.match(r.json.result.token, PERMANENT_RE)
  const token = r.json.result.token
  r = await control(runtime, 'GET', `/control/pairings/${qr.id}`)
  assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.canConfirm, false)
  assert.equal(r.raw.toString().includes('dsh1.'), false)
  r = await control(runtime, 'GET', '/control/devices')
  assert.equal(r.json.result.devices.length, 1)
  // Legacy confirm endpoint remains idempotent for already-confirmed direct pairings; wrong SAS is rejected.
  r = await control(runtime, 'POST', `/control/pairings/${qr.id}/confirm`, { deviceId, sas: '000000' === pairing.sas ? '000001' : '000000' })
  assert.equal(r.status, 409); assert.equal(r.json.error.details.reason, 'sas_mismatch')
  r = await control(runtime, 'POST', `/control/pairings/${qr.id}/confirm`, { deviceId, sas: pairing.sas })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed')
  const tokenId = r.json.result.tokenId; assert.equal(tokenId.length, 12)
  assert.equal(r.json.result.token, undefined)
  r = await control(runtime, 'GET', `/control/pairings/${qr.id}`)
  assert.equal(r.raw.toString().includes('dsh1.'), false)
  r = await control(runtime, 'GET', '/control/devices')
  assert.equal(r.json.result.devices.length, 1)
  assert.equal(r.raw.toString().includes('tokenHash'), false)
  assert.equal(r.raw.toString().includes('dsh1.'), false)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(qr.tok), { pairId: qr.id })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed')
  assert.equal(r.json.result.token, token)
  assert.match(token, PERMANENT_RE); assert.equal(token.length, 114)
  assert.equal(r.json.result.tokenId, tokenId)
  assert.equal(r.json.result.hub.deviceId, qr.dev)
  // ack clears the token buffer; completed is idempotent and never re-reveals it
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(qr.tok), { pairId: qr.id, tokenId })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'completed')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(qr.tok), { pairId: qr.id })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'completed'); assert.equal(r.json.result.token, undefined)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(qr.tok), { pairId: qr.id, tokenId })
  assert.equal(r.status, 200)
  // state.json must never contain a permanent or pairing plaintext token
  const persisted = await fs.readFile(path.join(runtime.dataDir, 'state.json'), 'utf8')
  assert.equal(persisted.includes(token), false); assert.equal(persisted.includes(qr.tok), false)
  assert.equal(persisted.includes(tokenId), true); assert.equal(persisted.includes('tokenHash'), true)
  // control token is not on disk
  assert.equal(persisted.includes(runtime.controlToken), false)
  assert.match(runtime.controlToken, CONTROL_RE)

  // LAN auth order and scope
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/rpc/health', { 'Content-Type': 'application/json' }, { params: {} })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/missing_token'); assert.ok(r.headers['www-authenticate'])
  r = await rpc(runtime, qr.tok, 'health', {})
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', rpcHeaders(token), { pairId: qr.id })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  r = await rpc(runtime, token, 'health', {}, { headers: { 'X-Boost-Protocol': '2' } })
  assert.equal(r.status, 426); assert.equal(r.json.error.code, 'protocol/unsupported_version'); assert.equal(r.headers['x-boost-protocol'], '1')
  r = await rpc(runtime, token, 'health', {}, { headers: { Origin: 'http://evil.example' } })
  assert.equal(r.status, 403); assert.equal(r.json.error.code, 'request/forbidden_origin')
  assert.equal(r.headers['access-control-allow-origin'], undefined)
  r = await rpc(runtime, token, 'health', {}, { headers: { 'X-Request-Id': 'not-a-uuid' } })
  assert.equal(r.status, 400); assert.equal(r.json.error.code, 'request/validation_failed')
  r = await rpc(runtime, token, 'session.deleteAll', {})
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'request/unknown_method')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/invoke', rpcHeaders(token), { params: {} })
  assert.equal(r.status, 404)
  r = await httpRequest(runtime.lan.port, 'GET', '/remote/rpc/session.list', rpcHeaders(token))
  assert.equal(r.status, 405); assert.equal(r.headers.allow, 'POST')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/rpc/session.list', rpcHeaders(token), [])
  assert.equal(r.status, 400); assert.equal(r.json.error.code, 'request/malformed')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/rpc/session.list', { ...rpcHeaders(token), 'Content-Type': 'text/plain' }, '{}')
  assert.equal(r.status, 415); assert.equal(r.json.error.code, 'request/unsupported_media_type')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/rpc/session.list', rpcHeaders(token), 'x'.repeat(1_048_577))
  assert.equal(r.status, 413); assert.equal(r.json.error.code, 'request/too_large')

  // health envelope, limits, capabilities
  r = await rpc(runtime, token, 'health', {})
  assert.equal(r.status, 200); assert.equal(r.json.ok, true)
  assert.equal(r.json.requestId, r.headers['x-request-id'])
  const h = r.json.result
  assert.equal(h.server.name, 'boost-connecter'); assert.equal(h.protocol.version, 1)
  assert.equal(h.hub.deviceId, qr.dev); assert.deepEqual(h.capabilities, ['session.history', 'sse', 'upload.sha256', 'approval-owner'])
  assert.equal(h.limits.maxJsonBodyBytes, 1_048_576); assert.equal(h.workspaceRoots.length, 1)
  assert.equal(h.workspaceRoots[0].rootReal, undefined)
})

test('v1.1 connection methods: QR/manual direct ticket and LAN code discovery', async t => {
  const { runtime, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const hubId = runtime.store.data.hub.deviceId
  // Create a desktop pairing session: the management plane receives all three
  // shareable representations (QR payload/SVG, temp token + hosts, 6-digit code).
  let r = await control(runtime, 'POST', '/control/pairings', {})
  assert.equal(r.status, 200)
  const pairing = r.json.result
  const qr = JSON.parse(pairing.qrPayload)
  assert.equal(pairing.pairingToken, qr.tok)
  assert.equal(pairing.code, pairing.sas)
  assert.ok(pairing.hosts.length > 0)
  r = await control(runtime, 'GET', `/control/pairings/${pairing.pairId}`)
  assert.equal(r.json.result.state, 'awaiting_scan')
  assert.equal(r.json.result.pairingToken, pairing.pairingToken)
  assert.equal(r.json.result.code, pairing.code)
  // 1) QR direct / manual temp-token+address use the same ticket flow. A QR scan
  // with a valid ticket needs no extra desktop confirmation step.
  const device1 = { deviceId: uuid(), name: 'QR Phone', platform: 'android', model: 'Pixel', appVersion: '0.1.0', protocolVersion: 1 }
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(pairing.pairingToken), { pairId: pairing.pairId, device: device1 })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.token, undefined)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(pairing.pairingToken), { pairId: pairing.pairId })
  assert.equal(r.json.result.state, 'confirmed'); const token1 = r.json.result.token; assert.equal(token1.length, 114)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(pairing.pairingToken), { pairId: pairing.pairId, tokenId: r.json.result.tokenId })
  assert.equal(r.json.result.state, 'completed')
  assert.equal((await rpc(runtime, token1, 'health', {})).json.result.hub.deviceId, hubId)

  // 2) LAN discovery + phone-entered verification code: no QR pairing ticket is
  // needed by the phone, only hubId (from mDNS/UDP) and the 6-digit code.
  r = await control(runtime, 'POST', '/control/pairings', {})
  const codePairing = r.json.result
  const device2 = { deviceId: uuid(), name: 'LAN Phone', platform: 'android', model: 'Pixel', appVersion: '0.1.0', protocolVersion: 1 }
  const wrongCode = String((Number(codePairing.code) + 1) % 1_000_000).padStart(6, '0')
  const wrongVer = `dshv1.${hubId}.${wrongCode}`
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(wrongVer), { device: device2 })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'pair/invalid_code')
  const ver = `dshv1.${hubId}.${codePairing.code}`
  // A verification token is not usable on normal RPC, and other token kinds are
  // not accepted on the code endpoint.
  r = await rpc(runtime, ver, 'health', {}); assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(token1), { device: device2 })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(codePairing.pairingToken), { device: device2 })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(ver), { device: device2 })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.pairId, codePairing.pairId)
  assert.match(r.json.result.token, PERMANENT_RE); assert.equal(r.json.result.token.length, 114)
  assert.equal(r.json.result.hub.deviceId, hubId); assert.equal(r.json.result.pairingToken, codePairing.pairingToken)
  const token2 = r.json.result.token, tokenId2 = r.json.result.tokenId
  // Same device retry before ack returns the same active token.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(ver), { device: device2 })
  assert.equal(r.status, 200); assert.equal(r.json.result.token, token2); assert.equal(r.json.result.tokenId, tokenId2)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(codePairing.pairingToken), { pairId: codePairing.pairId, tokenId: tokenId2 })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'completed')
  assert.equal((await rpc(runtime, token2, 'health', {})).status, 200)
  // Once the pairing ticket is completed/acknowledged it cannot be reused by code.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(ver), { device: device2 })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'pair/invalid_code')
  // Manual method uses the same temp token + a host:port chosen by the user.
  r = await control(runtime, 'POST', '/control/pairings', {})
  const manual = r.json.result
  const device3 = { deviceId: uuid(), name: 'Manual Phone', platform: 'android', model: 'Pixel', appVersion: '0.1.0', protocolVersion: 1 }
  const manualPairId = manual.pairingToken.split('.')[1]
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(manual.pairingToken), { pairId: manualPairId, device: device3 })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(manual.pairingToken), { pairId: manualPairId })
  assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.hub.deviceId, hubId)
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(manual.pairingToken), { pairId: manualPairId, tokenId: r.json.result.tokenId })
  assert.equal(r.json.result.state, 'completed')
})

test('v1.2: phone-initiated LAN popup, pairing alerts, self-unpair and history cleanup', async t => {
  const { runtime, dsh, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  dsh.addSession('s_sync', { title: 'Sync', cwd: work })
  const hubId = runtime.store.data.hub.deviceId
  // A desktop-created ticket does not pop a global alert until a phone connects.
  let r = await control(runtime, 'POST', '/control/pairings', {})
  assert.equal(runtime.devices.pairingAlert(), null)
  const qrPair = r.json.result
  const dQr = { deviceId: uuid(), name: 'QR Alert Phone', platform: 'android', model: 'Pixel', appVersion: '0.1.0', protocolVersion: 1 }
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/request', pairHeaders(qrPair.pairingToken), { pairId: qrPair.pairId, device: dQr })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed')
  let alert = runtime.devices.pairingAlert()
  assert.equal(alert.pairId, qrPair.pairId); assert.equal(alert.state, 'confirmed'); assert.equal(alert.code, qrPair.code); assert.equal(alert.device.name, dQr.name)
  // Finish ack so the alert closes and ticket is terminal.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/status', pairHeaders(qrPair.pairingToken), { pairId: qrPair.pairId })
  const qrToken = r.json.result.token, qrTokenId = r.json.result.tokenId
  await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(qrPair.pairingToken), { pairId: qrPair.pairId, tokenId: qrTokenId })
  assert.equal(runtime.devices.pairingAlert(), null)
  // Phone self-unpair: same LAN endpoint revokes the caller's device and closes SSE.
  const stream = await openSse(runtime, qrToken, 's_sync')
  await waitFor(() => sseText(stream).includes('event: ready'))
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/unpair', rpcHeaders(qrToken), {})
  assert.equal(r.status, 200); assert.equal(r.json.result.revoked, true); assert.equal(r.json.result.deviceId, dQr.deviceId)
  await waitFor(() => stream.ended)
  assert.ok(parseSse(sseText(stream)).some(f => f.event === 'revoked'))
  r = await rpc(runtime, qrToken, 'health', {}); assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/invalid_token')
  r = await control(runtime, 'GET', '/control/devices?includeRevoked=true'); assert.deepEqual(r.json.result.devices, [])
  assert.equal(runtime.store.data.devices.some(d => d.deviceId === dQr.deviceId), false)

  // LAN discovery "connect": phone asks the hub to show a code window, desktop
  // ticket is auto-created, phone never receives the code over the network.
  const initToken = `dshinit.${hubId}`
  const dLan = { deviceId: uuid(), name: 'LAN Popup Phone', platform: 'android', model: 'Pixel', appVersion: '0.1.0', protocolVersion: 1 }
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/initiate', rpcHeaders(initToken), { device: dLan })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'awaiting_code'); assert.equal(r.json.result.code, undefined); assert.equal(r.json.result.token, undefined)
  const initPairId = r.json.result.pairId
  alert = runtime.devices.pairingAlert()
  assert.equal(alert.pairId, initPairId); assert.equal(alert.state, 'awaiting_scan'); assert.equal(alert.code.length, 6); assert.equal(alert.device.name, dLan.name)
  // Same device retry reuses the same active phone-initiated ticket.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/initiate', rpcHeaders(initToken), { device: dLan })
  assert.equal(r.status, 200); assert.equal(r.json.result.pairId, initPairId)
  // Permanent/verification credentials cannot misuse the initiation endpoint.
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/initiate', rpcHeaders(qrToken), { device: dLan }); assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/wrong_scope')
  const wrongInit = `dshinit.${uuid()}`
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/initiate', rpcHeaders(wrongInit), { device: dLan }); assert.equal(r.status, 401)
  // The phone has to type the code read from the desktop popup.
  const ver = `dshv1.${hubId}.${alert.code}`
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(ver), { device: { ...dLan, deviceId: uuid() } })
  assert.equal(r.status, 401); assert.equal(r.json.error.code, 'pair/invalid_code')
  r = await httpRequest(runtime.lan.port, 'POST', '/remote/pair/code', rpcHeaders(ver), { device: dLan })
  assert.equal(r.status, 200); assert.equal(r.json.result.state, 'confirmed'); assert.equal(r.json.result.token.length, 114)
  const lanToken = r.json.result.token, lanTokenId = r.json.result.tokenId
  alert = runtime.devices.pairingAlert(); assert.equal(alert.pairId, initPairId); assert.equal(alert.state, 'confirmed')
  await httpRequest(runtime.lan.port, 'POST', '/remote/pair/ack', pairHeaders(r.json.result.pairingToken), { pairId: initPairId, tokenId: lanTokenId })
  assert.equal(runtime.devices.pairingAlert(), null)
  assert.equal((await rpc(runtime, lanToken, 'health', {})).status, 200)
})

test('v1.3: session.options exposes DSH models/reasoning and selectModel persists', async t => {
  const { runtime, dsh, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  dsh.addSession('s_model', { title: 'Model test', cwd: work })
  const { token } = await pairDevice(runtime)
  let r = await rpc(runtime, token, 'session.options', { sessionId: 's_model' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.result.current, { provider: 'deepseek', model: 'deepseek-chat' })
  const reasoner = r.json.result.models.find(m => m.provider === 'deepseek' && m.model === 'deepseek-reasoner')
  assert.deepEqual(reasoner.reasoningEfforts.map(e => e.id), ['low', 'high'])
  assert.equal(reasoner.defaultReasoningEffort, 'high')
  assert.equal(r.json.result.models.length, 3)
  r = await rpc(runtime, token, 'session.selectModel', { sessionId: 's_model', provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.selected, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  r = await rpc(runtime, token, 'session.options', { sessionId: 's_model' })
  assert.deepEqual(r.json.result.current, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  // selecting a model without effort clears the previous reasoning effort
  r = await rpc(runtime, token, 'session.selectModel', { sessionId: 's_model', provider: 'local', model: 'local-small' })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.selected, { provider: 'local', model: 'local-small' })
  r = await rpc(runtime, token, 'session.selectModel', { sessionId: 's_model', provider: 'deepseek', model: 'nope' })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'session/model_unavailable')
  r = await rpc(runtime, token, 'session.selectModel', { sessionId: 's_model', provider: '', model: 'x' })
  assert.equal(r.status, 400)
  r = await rpc(runtime, token, 'session.options', { sessionId: 'missing' })
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'session/not_found')
})

test('v1.4: session.list hides archived sessions and exposes project grouping metadata', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token } = await pairDevice(runtime)
  const projectA = path.join(base, 'projects', 'Alpha')
  const projectB = path.join(base, 'projects', 'Beta')
  dsh.addSession('s_a', { title: 'A1', cwd: projectA, updatedAt: 400 })
  dsh.addSession('s_b', { title: 'A2', cwd: projectA, updatedAt: 300 })
  dsh.addSession('s_c', { title: 'C1', cwd: projectB, updatedAt: 200 })
  dsh.addSession('s_d', { title: 'Loose', cwd: '', updatedAt: 100 })
  dsh.addSession('s_empty', { title: '新会话', cwd: projectA, updatedAt: 900 })
  dsh.addSession('s_empty_used', { title: '新会话', cwd: projectA, updatedAt: 50 })
  dsh.appendRaw('s_empty_used', 'user/message', { id: 'm_used', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { time: 50, emit: false })
  const reg = dsh.services.get('workspaceRegistry')
  reg.sessionIds = undefined
  reg.list = () => [{ id: 'ws_a', title: 'Project Alpha', sessionIds: ['s_a', 's_b', 's_archived'] }]
  reg.archivedSessionIds = ['s_archived']
  const r = await rpc(runtime, token, 'session.list', { limit: 20 })
  assert.equal(r.status, 200)
  const items = r.json.result.items
  assert.deepEqual(items.map(x => x.sessionId), ['s_a', 's_b', 's_c', 's_d', 's_empty_used'])
  assert.equal(items.some(x => x.sessionId === 's_empty'), false, 'empty 新会话 shells must stay hidden')
  assert.equal(items.find(x => x.sessionId === 's_a').projectId, 'ws_a')
  assert.equal(items.find(x => x.sessionId === 's_a').projectLabel, 'Project Alpha')
  assert.equal(items.find(x => x.sessionId === 's_b').projectLabel, 'Project Alpha')
  assert.equal(items.find(x => x.sessionId === 's_c').projectLabel, 'Beta')
  assert.match(items.find(x => x.sessionId === 's_c').projectId, /^cwd_[0-9a-f]{12}$/)
  assert.equal(items.find(x => x.sessionId === 's_d').projectId, 'unfiled')
  assert.equal(items.find(x => x.sessionId === 's_d').projectLabel, '未分组')
  assert.equal(JSON.stringify(r.json).includes(base), false, 'local project paths must never be sent')
})

test('v1.5: session.workspaces lists DSH projects and session.create targets the chosen workspace', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token } = await pairDevice(runtime)
  const alphaPath = path.join(base, 'alpha'); await fs.mkdir(alphaPath)
  const registry = dsh.services.get('workspaceRegistry')
  registry.workspaces = [{ id: 'ws_alpha', title: 'Alpha', path: alphaPath, sessionIds: [] }]
  let r = await rpc(runtime, token, 'session.workspaces', {})
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.items, [{ workspaceId: 'ws_alpha', label: 'Alpha' }])
  r = await rpc(runtime, token, 'session.create', { clientRequestId: uuid(), workspaceId: 'ws_alpha' })
  assert.equal(r.status, 200)
  const sid = r.json.result.sessionId
  assert.equal(dsh.sessions.get(sid).cwd, alphaPath)
  assert.ok(registry.workspaces[0].sessionIds.includes(sid))
  r = await rpc(runtime, token, 'session.create', { clientRequestId: uuid(), workspaceId: 'missing' })
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'workspace/root_not_found')
  r = await rpc(runtime, token, 'session.create', { clientRequestId: uuid(), workspaceId: 'ws_alpha', rootId: 'r_x' })
  assert.equal(r.status, 400)

  // Cleanup archives only truly empty "新会话" shells, never used sessions.
  dsh.addSession('s_used', { title: '新会话', cwd: alphaPath })
  dsh.appendRaw('s_used', 'user/message', { id: 'm_used', role: 'user', content: [{ type: 'text', text: 'real prompt' }], source: { kind: 'user' } })
  const result = await runtime.sessions.cleanupEmptySessions()
  assert.ok(result.archived >= 1)
  assert.ok(registry.archivedSessionIds.includes(sid))
  assert.equal(registry.archivedSessionIds.includes('s_used'), false)
})

test('v1.6: queue snapshot exposes pending prompts and supports steer/remove', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token } = await pairDevice(runtime)
  dsh.addSession('s_queue', { title: 'Queue test', running: true })
  const s = dsh.sessions.get('s_queue')
  s.queue = [
    { id: 'msg_q1', placement: 'queued', rpcId: 'rpc_q1', content: [{ type: 'text', text: '排队消息一' }] },
    { id: 'msg_ctx', placement: 'context', rpcId: 'rpc_ctx', content: [{ type: 'text', text: 'private context' }] },
  ]
  let r = await rpc(runtime, token, 'session.queue', { sessionId: 's_queue' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.result.queue, [{ itemId: 'msg_q1', placement: 'queued', clientMessageId: 'rpc_q1', text: '排队消息一' }])
  r = await rpc(runtime, token, 'session.history', { sessionId: 's_queue', limit: 10 })
  assert.deepEqual(r.json.result.state.queue, r.json ? (await rpc(runtime, token, 'session.queue', { sessionId: 's_queue' })).json.result.queue : null)
  r = await rpc(runtime, token, 'session.updateQueue', { sessionId: 's_queue', itemId: 'msg_q1', action: 'steer' })
  assert.equal(r.status, 200); assert.equal(r.json.result.accepted, true); assert.equal(r.json.result.queue[0].placement, 'steering')
  r = await rpc(runtime, token, 'session.updateQueue', { sessionId: 's_queue', itemId: 'msg_q1', action: 'remove' })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.queue, [])
  r = await rpc(runtime, token, 'session.updateQueue', { sessionId: 's_queue', itemId: 'msg_gone', action: 'remove' })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'session/queue_item_not_found')
  r = await rpc(runtime, token, 'session.updateQueue', { sessionId: 's_queue', itemId: 'msg_q1', action: 'edit' })
  assert.equal(r.status, 400)
})

test('session RPC, durable SSE, replay and resync/history', async t => {
  const { runtime, dsh, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  dsh.addSession('s_seed', { title: '已有会话', cwd: work, updatedAt: 1000 })
  dsh.addSession('s_sub', { title: 'child', cwd: work, updatedAt: 2000, origin: 'subagent' })
  dsh.addSession('s_old', { title: 'no title', cwd: work, updatedAt: 500 })
  const { token, deviceId } = await pairDevice(runtime)

  let r = await rpc(runtime, token, 'session.list', {})
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.result.items.map(x => x.sessionId).sort(), ['s_old', 's_seed'])
  assert.equal(r.json.result.items.find(x => x.sessionId === 's_seed').title, '已有会话')
  assert.equal(r.json.result.items.find(x => x.sessionId === 's_seed').workspaceLabel, 'work')
  assert.equal(JSON.stringify(r.json).includes(work), false)
  r = await rpc(runtime, token, 'session.list', { limit: 1 })
  assert.equal(r.json.result.items.length, 1); assert.ok(r.json.result.nextCursor)
  const second = await rpc(runtime, token, 'session.list', { limit: 1, cursor: r.json.result.nextCursor })
  assert.equal(second.json.result.items.length, 1); assert.notEqual(second.json.result.items[0].sessionId, r.json.result.items[0].sessionId)
  const repeat = await rpc(runtime, token, 'session.list', { limit: 1, cursor: r.json.result.nextCursor })
  assert.deepEqual(repeat.json.result, second.json.result)
  r = await rpc(runtime, token, 'session.list', { limit: 201 }); assert.equal(r.status, 400)

  // session.create persistent idempotency across a different X-Request-Id
  const rootId = (await rpc(runtime, token, 'workspace.list', {})).json.result.roots[0].rootId
  const crid = uuid()
  r = await rpc(runtime, token, 'session.create', { clientRequestId: crid, rootId, agentPreset: 'default' })
  assert.equal(r.status, 200); const sid = r.json.result.sessionId; assert.ok(sid)
  r = await rpc(runtime, token, 'session.create', { clientRequestId: crid, rootId, agentPreset: 'default' })
  assert.equal(r.status, 200); assert.equal(r.json.result.sessionId, sid)
  r = await rpc(runtime, token, 'session.create', { clientRequestId: crid, rootId, agentPreset: 'research' })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'request/idempotency_conflict')
  r = await rpc(runtime, token, 'session.create', { clientRequestId: uuid(), rootId: 'r_nope' }); assert.equal(r.status, 404)
  r = await rpc(runtime, token, 'session.create', { clientRequestId: uuid(), rootId, agentPreset: 'nope' })
  assert.equal(r.status, 400); assert.equal(r.json.error.code, 'session/preset_unknown')

  // initial history is empty and cold-safe
  r = await rpc(runtime, token, 'session.history', { sessionId: sid })
  assert.equal(r.status, 200); assert.equal(r.json.result.headSeq, 0); assert.deepEqual(r.json.result.events, [])
  assert.match(r.json.result.epoch, /^ep_[A-Za-z0-9_-]{16}$/)
  assert.equal(r.json.result.state.running, false); assert.deepEqual(r.json.result.state.approvalOwner, { mode: 'desktop' })
  const epoch = r.json.result.epoch
  assert.equal(r.json.result.headCursor, `${epoch}:0`)
  // sendMessage durable idempotency by clientMessageId with fresh X-Request-Id
  const cmid = uuid()
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: sid, clientMessageId: cmid, text: 'hello phone', mode: 'queue' })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result, { accepted: true, clientMessageId: cmid })
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: sid, clientMessageId: cmid, text: 'hello phone', mode: 'queue' })
  assert.equal(r.status, 200)
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: sid, clientMessageId: cmid, text: 'changed', mode: 'queue' })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'request/idempotency_conflict')
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: sid, clientMessageId: uuid(), text: '   ' })
  assert.equal(r.status, 400)
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: sid, clientMessageId: uuid(), text: 'x'.repeat(70000) })
  assert.equal(r.status, 413)
  assert.equal(dsh.messages.size, 1)

  // SSE starts with ready; Last-Event-ID equal to head resumes with replayFromSeq null
  let stream = await openSse(runtime, token, sid, `${epoch}:1`)
  await waitFor(() => sseText(stream).includes('event: ready'))
  let frames = parseSse(sseText(stream))
  assert.equal(frames[0].event, 'ready'); assert.equal(frames[0].data.resuming, true); assert.equal(frames[0].data.replayFromSeq, null)
  assert.equal(frames[0].data.headSeq, 1); assert.equal(frames[0].data.state.running, false)
  // turn.started is seq2 and assistant.message seq3, delivered live
  dsh.appendRaw(sid, 'turn/start', { turn: 1 })
  dsh.appendRaw(sid, 'assistant/message', { turn: 1, step: 1, message: { id: 'm_a1', content: [{ type: 'text', text: 'hi' }] } })
  await waitFor(() => sseText(stream).includes('"type":"assistant.message"'))
  frames = parseSse(sseText(stream))
  assert.equal(frames[1].event, 'turn.started'); assert.equal(frames[1].id, `${epoch}:2`)
  assert.equal(frames[2].event, 'assistant.message'); assert.equal(frames[2].id, `${epoch}:3`); assert.equal(frames[2].data.data.content[0].text, 'hi')
  // ephemeral delta does not update cursor or enter history
  dsh.ctx.handlersFor('agent/assistant-stream').forEach(({ handler }) => {
    handler({ agent: { id: sid }, frame: { type: 'start', attemptId: 'att_1', turn: 1, step: 2 } })
    handler({ agent: { id: sid }, frame: { type: 'chunk', attemptId: 'att_1', time: Date.now(), chunk: { type: 'text-delta', index: 0, text: 'partial' } } })
    handler({ agent: { id: sid }, frame: { type: 'chunk', attemptId: 'att_1', time: Date.now(), chunk: { type: 'reasoning-delta', index: 1, text: 'think' } } })
  })
  await waitFor(() => sseText(stream).includes('"type":"assistant.delta"'))
  const delta = parseSse(sseText(stream)).find(f => f.event === 'assistant.delta')
  assert.equal(delta.id, undefined); assert.equal(delta.data.channel, 'text'); assert.equal(delta.data.delta, 'partial')
  assert.equal(delta.data.attemptId, 'att_1'); assert.equal(delta.data.turn, 1); assert.equal(delta.data.step, 2)
  stream.req.destroy(); await new Promise(r => setTimeout(r, 20))

  // replay from seq1 (ring still holds 1..3)
  stream = await openSse(runtime, token, sid, `${epoch}:1`)
  await waitFor(() => parseSse(sseText(stream)).some(f => f.event === 'assistant.message'))
  frames = parseSse(sseText(stream))
  assert.equal(frames[0].event, 'ready'); assert.equal(frames[0].data.resuming, true); assert.equal(frames[0].data.replayFromSeq, 2)
  assert.deepEqual(frames.slice(1).map(f => f.data.seq), [2, 3])
  stream.req.destroy(); await new Promise(r => setTimeout(r, 20))

  // offline buffer eviction: emit seq4..6, ringSize=4 leaves 3..6; cursor1 needs 2..6
  dsh.appendRaw(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  dsh.appendRaw(sid, 'turn/start', { turn: 2 })
  dsh.appendRaw(sid, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await waitFor(() => runtime.hub.headSeq(sid) === 6)
  stream = await openSse(runtime, token, sid, `${epoch}:1`)
  await waitFor(() => stream.ended)
  frames = parseSse(sseText(stream))
  assert.equal(frames.length, 1); assert.equal(frames[0].event, 'resync_required')
  assert.equal(frames[0].data.reason, 'cursor_evicted'); assert.equal(frames[0].data.headSeq, 6); assert.equal(frames[0].data.earliestAvailableSeq, 3)
  stream.req.destroy()
  // invalid / old epoch / ahead cursors
  for (const [cursor, reason] of [['bad', 'cursor_invalid'], [`ep_${'B'.repeat(16)}:1`, 'epoch_mismatch'], [`${epoch}:99`, 'cursor_ahead']]) {
    stream = await openSse(runtime, token, sid, cursor)
    await waitFor(() => stream.ended)
    const f = parseSse(sseText(stream))[0]
    assert.equal(f.event, 'resync_required'); assert.equal(f.data.reason, reason)
    stream.req.destroy()
  }
  // history latest/before/after and epoch mismatch
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, limit: 2 })
  assert.equal(r.status, 200); assert.equal(r.json.result.headSeq, 6)
  assert.deepEqual(r.json.result.events.map(e => e.seq), [5, 6]); assert.equal(r.json.result.hasMoreOlder, true); assert.equal(r.json.result.hasMoreNewer, false)
  assert.equal(r.json.result.events[1].data.reason, 'aborted'); assert.equal(r.json.result.events[1].data.abortCause, 'user')
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, limit: 2, beforeSeq: 5 })
  assert.deepEqual(r.json.result.events.map(e => e.seq), [3, 4]); assert.equal(r.json.result.hasMoreOlder, true); assert.equal(r.json.result.hasMoreNewer, true)
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, limit: 2, afterSeq: 1, epoch })
  assert.deepEqual(r.json.result.events.map(e => e.seq), [2, 3]); assert.equal(r.json.result.hasMoreNewer, true); assert.equal(r.json.result.hasMoreOlder, true)
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, afterSeq: 1, epoch: `ep_${'B'.repeat(16)}` })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'session/epoch_mismatch'); assert.equal(r.json.error.details.currentEpoch, epoch)
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, afterSeq: 1 })
  assert.equal(r.status, 409)
  r = await rpc(runtime, token, 'session.history', { sessionId: sid, beforeSeq: 3, afterSeq: 1 })
  assert.equal(r.status, 400)
  r = await rpc(runtime, token, 'session.history', { sessionId: 'missing' }); assert.equal(r.status, 404); assert.equal(r.json.error.code, 'session/not_found')
  r = await rpc(runtime, token, 'session.cancel', { sessionId: sid }); assert.deepEqual(r.json.result, { accepted: true })
  // SSE endpoint errors
  r = await httpRequest(runtime.lan.port, 'GET', `/remote/events?sessionId=${sid}`, { Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1' })
  assert.equal(r.status, 406); assert.equal(r.json.error.code, 'request/not_acceptable')
  r = await httpRequest(runtime.lan.port, 'GET', '/remote/events?sessionId=nope', { Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1', Accept: 'text/event-stream' })
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'session/not_found')
  // unknown session paths are authenticated before 404
  r = await httpRequest(runtime.lan.port, 'GET', '/remote/events?sessionId=nope', { Accept: 'text/event-stream' })
  assert.equal(r.status, 401)
  assert.equal(deviceId, runtime.store.data.devices.find(d => d.tokenId === runtime.store.data.devices[0].tokenId).deviceId)
})

const sha = value => crypto.createHash('sha256').update(value).digest('hex')

async function uploadChunk(runtime, token, transferId, start, total, body, { requestId = uuid(), totalInRange = total, chunkSha } = {}) {
  const text = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const headers = rpcHeaders(token, requestId, {
    'Content-Type': 'application/octet-stream',
    'Content-Range': `bytes ${start}-${start + text.length - 1}/${totalInRange}`,
    ...(chunkSha ? { 'X-Boost-Chunk-Sha256': chunkSha } : {}),
  })
  return await httpRequest(runtime.lan.port, 'PUT', `/remote/uploads/${transferId}`, headers, text)
}

async function completeUpload(runtime, token, transferId, requestId = uuid(), body = {}) {
  return await httpRequest(runtime.lan.port, 'POST', `/remote/uploads/${transferId}/complete`, rpcHeaders(token, requestId), body)
}

test('workspace browsing, Range download, chunked durable upload, atomic finalize and restart', async t => {
  const { runtime, dsh, base, work, data } = await setup({ defaultChunkBytes: 4, maxChunkBytes: 8 })
  let runtime2
  t.after(async () => {
    await closeRuntime(runtime)
    if (runtime2) await closeRuntime(runtime2)
    await fs.rm(base, { recursive: true, force: true })
  })
  await fs.mkdir(path.join(work, 'docs'))
  await fs.writeFile(path.join(work, 'docs', 'a.md'), 'A')
  await fs.writeFile(path.join(work, 'hello.txt'), 'hello world')
  const { token, deviceId } = await pairDevice(runtime)

  let r = await rpc(runtime, token, 'workspace.list', {})
  assert.equal(r.status, 200); const rootId = r.json.result.roots[0].rootId
  assert.equal(JSON.stringify(r.json.result).includes(work), false)
  r = await rpc(runtime, token, 'workspace.list', { rootId })
  assert.deepEqual(r.json.result.entries.map(e => e.name), ['docs', 'hello.txt'])
  assert.equal(r.json.result.entries[1].size, 11); assert.ok(r.json.result.entries[1].etag.startsWith('"bc1-'))
  r = await rpc(runtime, token, 'workspace.list', { rootId, path: 'docs', limit: 1 })
  assert.equal(r.json.result.entries.length, 1); assert.equal(r.json.result.nextCursor, null)
  for (const bad of ['../x', 'a/../b', '/etc/passwd', 'C:\\Windows\\win.ini', 'CON', 'a\\b', 'a//b']) {
    r = await rpc(runtime, token, 'workspace.list', { rootId, path: bad })
    assert.equal(r.status, 400, bad); assert.equal(r.json.error.code, 'workspace/invalid_path')
  }
  r = await rpc(runtime, token, 'workspace.download', { rootId, path: 'hello.txt' })
  assert.equal(r.status, 200); const dl = r.json.result
  assert.equal(dl.size, 11); assert.equal(dl.name, 'hello.txt'); assert.equal(dl.sha256, sha('hello world'))
  assert.equal(dl.contentUrl, `/remote/transfers/${dl.transferId}/content`)
  const getContent = async (extra = {}) => await httpRequest(runtime.lan.port, 'GET', dl.contentUrl, rpcHeaders(token, uuid(), { Accept: '*/*', ...extra }))
  let g = await getContent()
  assert.equal(g.status, 200); assert.equal(g.raw.toString(), 'hello world')
  assert.equal(g.headers['accept-ranges'], 'bytes'); assert.equal(g.headers['content-type'], 'application/octet-stream')
  assert.equal(g.headers.etag, dl.etag); assert.ok(g.headers['content-disposition'].includes("filename*=UTF-8''hello.txt"))
  assert.equal(g.headers['content-encoding'], undefined)
  g = await getContent({ Range: 'bytes=6-' })
  assert.equal(g.status, 206); assert.equal(g.raw.toString(), 'world'); assert.equal(g.headers['content-range'], 'bytes 6-10/11'); assert.equal(g.headers['content-length'], '5')
  g = await getContent({ Range: 'bytes=0-4' })
  assert.equal(g.status, 206); assert.equal(g.raw.toString(), 'hello'); assert.equal(g.headers['content-range'], 'bytes 0-4/11')
  g = await getContent({ Range: 'bytes=0-999' })
  assert.equal(g.status, 206); assert.equal(g.raw.toString(), 'hello world'); assert.equal(g.headers['content-range'], 'bytes 0-10/11')
  g = await getContent({ Range: 'bytes=11-' })
  assert.equal(g.status, 416); assert.equal(g.json.error.code, 'transfer/range_not_satisfiable'); assert.equal(g.headers['content-range'], 'bytes */11')
  g = await getContent({ Range: 'bytes=5-2' }); assert.equal(g.status, 400); assert.equal(g.json.error.code, 'transfer/invalid_range')
  g = await getContent({ Range: 'bytes=0-1,3-4' }); assert.equal(g.status, 200); assert.equal(g.raw.toString(), 'hello world')
  // source changed between ticket and content => 412 JSON, never mixed bytes
  await fs.writeFile(path.join(work, 'hello.txt'), 'changed world!')
  g = await getContent(); assert.equal(g.status, 412); assert.equal(g.json.error.code, 'transfer/source_changed')
  r = await rpc(runtime, token, 'workspace.download', { rootId, path: 'docs' }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'workspace/is_directory')
  r = await rpc(runtime, token, 'workspace.download', { rootId, path: 'missing.txt' }); assert.equal(r.status, 404)
  // delete and rename RPC basics
  await fs.writeFile(path.join(work, 'del.txt'), 'd')
  r = await rpc(runtime, token, 'workspace.delete', { rootId, path: 'del.txt' }); assert.equal(r.json.result.deleted, true)
  r = await rpc(runtime, token, 'workspace.delete', { rootId, path: 'del.txt' }); assert.equal(r.json.result.deleted, false)
  r = await rpc(runtime, token, 'workspace.rename', { rootId, from: 'missing', to: 'x' }); assert.equal(r.status, 404)

  // chunked upload with durable offset, checksum and idempotent retries
  const content = Buffer.from('0123456789')
  const uploadId = uuid()
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uploadId, rootId, path: 'up.bin', size: 10, sha256: sha(content), conflictPolicy: 'fail' })
  assert.equal(r.status, 200); const up = r.json.result
  assert.equal(up.offset, 0); assert.equal(up.state, 'uploading'); assert.equal(up.chunkSize, 4); assert.equal(up.maxChunkBytes, 8)
  assert.match(up.transferId, /^upl_[A-Za-z0-9_-]{22}$/)
  const retryId = uuid()
  let response = await uploadChunk(runtime, token, up.transferId, 0, 10, content.subarray(0, 4), { requestId: retryId, chunkSha: sha(content.subarray(0, 4)) })
  assert.equal(response.status, 200); assert.deepEqual(response.json.result, { transferId: up.transferId, state: 'uploading', offset: 4, size: 10, allBytesReceived: false })
  response = await uploadChunk(runtime, token, up.transferId, 0, 10, content.subarray(0, 4), { requestId: retryId, chunkSha: sha(content.subarray(0, 4)) })
  assert.equal(response.status, 200); assert.equal(response.json.result.offset, 4) // cached first result, not a second write
  r = await httpRequest(runtime.lan.port, 'GET', `/remote/uploads/${up.transferId}`, rpcHeaders(token)); assert.equal(r.json.result.offset, 4)
  response = await uploadChunk(runtime, token, up.transferId, 0, 10, content.subarray(0, 4))
  assert.equal(response.status, 409); assert.equal(response.json.error.code, 'transfer/offset_mismatch'); assert.deepEqual(response.json.error.details, { expectedOffset: 4, size: 10 })
  response = await uploadChunk(runtime, token, up.transferId, 4, 10, content.subarray(4, 8), { chunkSha: sha(content.subarray(0, 4)) })
  assert.equal(response.status, 409); assert.equal(response.json.error.code, 'transfer/checksum_mismatch')
  r = await httpRequest(runtime.lan.port, 'GET', `/remote/uploads/${up.transferId}`, rpcHeaders(token)); assert.equal(r.json.result.offset, 4)
  response = await uploadChunk(runtime, token, up.transferId, 4, 10, content.subarray(4, 8), { chunkSha: sha(content.subarray(4, 8)) })
  assert.equal(response.status, 200); assert.equal(response.json.result.offset, 8)
  response = await uploadChunk(runtime, token, up.transferId, 8, 10, content.subarray(8, 10), { chunkSha: sha(content.subarray(8, 10)) })
  assert.equal(response.status, 200); assert.equal(response.json.result.state, 'received'); assert.equal(response.json.result.allBytesReceived, true)
  // all bytes received is not yet visible at the target path
  await assert.rejects(() => fs.stat(path.join(work, 'up.bin')))
  const completeRid = uuid()
  response = await completeUpload(runtime, token, up.transferId, completeRid)
  assert.equal(response.status, 200); assert.equal(response.json.result.state, 'completed'); assert.equal(response.json.result.finalPath, 'up.bin')
  assert.equal(response.json.result.sha256, sha(content)); assert.deepEqual(await fs.readFile(path.join(work, 'up.bin')), content)
  const firstComplete = response.json.result
  response = await completeUpload(runtime, token, up.transferId, completeRid); assert.equal(response.status, 200); assert.deepEqual(response.json.result, firstComplete)
  response = await completeUpload(runtime, token, up.transferId); assert.equal(response.status, 200); assert.deepEqual(response.json.result, firstComplete)
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uploadId, rootId, path: 'up.bin', size: 10, sha256: sha(content) })
  assert.equal(r.json.result.state, 'completed'); assert.equal(r.json.result.finalPath, 'up.bin')
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uploadId, rootId, path: 'other.bin', size: 10, sha256: sha(content) })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'request/idempotency_conflict')
  // expired/cancelled idem reuse and whole-file checksum failure
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'badhash.bin', size: 1, sha256: '0'.repeat(64) })
  const badId = r.json.result.transferId
  response = await uploadChunk(runtime, token, badId, 0, 1, Buffer.from('x')); assert.equal(response.status, 200)
  response = await completeUpload(runtime, token, badId); assert.equal(response.status, 409); assert.equal(response.json.error.code, 'transfer/checksum_mismatch')
  await assert.rejects(() => fs.stat(path.join(work, 'badhash.bin')))
  response = await httpRequest(runtime.lan.port, 'DELETE', `/remote/uploads/${badId}`, rpcHeaders(token)); assert.equal(response.status, 200)
  response = await completeUpload(runtime, token, badId); assert.equal(response.status, 409); assert.equal(response.json.error.code, 'transfer/state_conflict')
  // conflictPolicy fail, cancel, rename, overwrite and zero-byte files
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'up.bin', size: 3, sha256: sha('abc'), conflictPolicy: 'fail' })
  const failId = r.json.result.transferId
  response = await uploadChunk(runtime, token, failId, 0, 3, 'abc'); assert.equal(response.status, 200)
  response = await completeUpload(runtime, token, failId); assert.equal(response.status, 409); assert.equal(response.json.error.code, 'workspace/already_exists')
  r = await httpRequest(runtime.lan.port, 'GET', `/remote/uploads/${failId}`, rpcHeaders(token)); assert.equal(r.json.result.state, 'received')
  response = await httpRequest(runtime.lan.port, 'DELETE', `/remote/uploads/${failId}`, rpcHeaders(token)); assert.equal(response.json.result.state, 'cancelled')
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'up.bin', size: 3, sha256: sha('xyz'), conflictPolicy: 'rename' })
  const renameId = r.json.result.transferId
  await uploadChunk(runtime, token, renameId, 0, 3, 'xyz')
  response = await completeUpload(runtime, token, renameId); assert.equal(response.status, 200); assert.equal(response.json.result.finalPath, 'up (1).bin')
  assert.equal(await fs.readFile(path.join(work, 'up (1).bin'), 'utf8'), 'xyz')
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'up.bin', size: 3, sha256: sha('new'), conflictPolicy: 'overwrite' })
  const overwriteId = r.json.result.transferId
  await uploadChunk(runtime, token, overwriteId, 0, 3, 'new')
  response = await completeUpload(runtime, token, overwriteId); assert.equal(response.status, 200); assert.equal(response.json.result.finalPath, 'up.bin')
  assert.equal(await fs.readFile(path.join(work, 'up.bin'), 'utf8'), 'new')
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'empty.bin', size: 0, sha256: sha('') })
  const zeroId = r.json.result.transferId; assert.equal(r.json.result.state, 'received')
  response = await completeUpload(runtime, token, zeroId); assert.equal(response.status, 200); assert.equal((await fs.stat(path.join(work, 'empty.bin'))).size, 0)
  // upload validation fails closed
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'nope/x', size: 1 }); assert.equal(r.status, 404)
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId, path: 'x', size: 1_000_000_000_000 }); assert.equal(r.status, 413); assert.equal(r.json.error.code, 'workspace/too_large')
  // wrong owner of an upload/nonexistent gets the same 404
  const other = await pairDevice(runtime)
  r = await httpRequest(runtime.lan.port, 'GET', `/remote/uploads/${renameId}`, rpcHeaders(other.token)); assert.equal(r.status, 404); assert.equal(r.json.error.code, 'transfer/not_found')

  // restart persistence: pending upload offset and idempotency survive, token hash remains valid
  const restId = uuid()
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: restId, rootId, path: 'restart.bin', size: 8, sha256: sha('abcdefgh') })
  const restTransfer = r.json.result.transferId
  response = await uploadChunk(runtime, token, restTransfer, 0, 8, 'abcd'); assert.equal(response.status, 200)
  const sentMsgId = uuid()
  r = await rpc(runtime, token, 'session.sendMessage', { sessionId: dsh.addSession('s_restart'), clientMessageId: sentMsgId, text: 'persist me' }); assert.equal(r.status, 200)
  await closeRuntime(runtime)
  runtime2 = new Runtime(dsh.ctx, {
    lanPort: 0, controlPort: 0, workspaceRoots: [work], dataDir: data,
    discovery: false, heartbeatMs: 150, eventRingSize: 4, eventRingTtlMs: 600_000, defaultChunkBytes: 4, maxChunkBytes: 8,
  })
  await runtime2.start()
  r = await httpRequest(runtime2.lan.port, 'GET', `/remote/uploads/${restTransfer}`, rpcHeaders(token))
  assert.equal(r.status, 200); assert.equal(r.json.result.offset, 4); assert.equal(r.json.result.state, 'uploading')
  const part = path.join(data, 'uploads', `${restTransfer}.part`)
  assert.equal((await fs.stat(part)).size, 4)
  response = await uploadChunk(runtime2, token, restTransfer, 4, 8, 'efgh', { chunkSha: sha('efgh') }); assert.equal(response.status, 200); assert.equal(response.json.result.offset, 8)
  response = await completeUpload(runtime2, token, restTransfer); assert.equal(response.status, 200); assert.equal(await fs.readFile(path.join(work, 'restart.bin'), 'utf8'), 'abcdefgh')
  r = await rpc(runtime2, token, 'session.sendMessage', { sessionId: 's_restart', clientMessageId: sentMsgId, text: 'persist me' }); assert.equal(r.status, 200)
  assert.equal([...dsh.messages.keys()].filter(k => k.includes(sentMsgId)).length, 1)
})

test('v1.8: user-questions bridge shows computer-control permission on phone and returns the chosen option', async t => {
  const { runtime, dsh, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  dsh.addSession('s_q', { title: 'Permission test', cwd: work })
  const { token, deviceId } = await pairDevice(runtime, { name: 'Phone' })
  const handler = dsh.ctx.handlersFor('user-questions/request')[0].handler
  let nextCalled = 0
  // A desktop-owned permission question (carries an intent) stays on the desktop.
  let out = await handler({ agent: { id: 's_q' }, questions: [{ id: 'q', question: 'Allow?', detail: 'scope', options: [{ label: 'Yes' }, { label: 'No' }], intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }] }, async () => { nextCalled++; return { answers: [] } })
  assert.deepEqual(out, { answers: [] }); assert.equal(nextCalled, 1)
  let r = await control(runtime, 'PUT', '/control/sessions/s_q/approval-owner', { mode: 'remote', deviceId })
  assert.equal(r.status, 200)
  const stream = await openSse(runtime, token, 's_q')
  await waitFor(() => sseText(stream).includes('event: ready'))
  const questions = [{
    id: 'cua-system-input', question: 'Allow computer use to control the keyboard and mouse?', detail: 'The agent will be able to control system input for this session.',
    options: [{ label: 'Allow' }, { label: 'Deny' }],
    intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', display: { question: { en: 'Allow computer control?', zh: '允许控制电脑吗？' }, detail: { en: 'Control keyboard and mouse.', zh: '将控制键盘和鼠标。' }, approve: { en: 'Allow' } } },
  }]
  const abort = new AbortController()
  const pending = handler({ agent: { id: 's_q' }, questions, signal: abort.signal }, async () => { throw new Error('desktop must not be asked') })
  await waitFor(() => sseText(stream).includes('event: question.requested'))
  const requested = parseSse(sseText(stream)).find(f => f.event === 'question.requested')
  const qid = requested.data.questionId
  assert.match(qid, /^q_[A-Za-z0-9_-]{22}$/)
  assert.equal(requested.data.questions[0].intent.kind, 'approval')
  assert.equal(requested.data.questions[0].intent.display.question.zh, '允许控制电脑吗？')
  assert.equal(requested.data.questions[0].options[0].label, 'Allow')
  r = await rpc(runtime, token, 'session.history', { sessionId: 's_q' })
  assert.equal(r.json.result.state.pendingQuestions.length, 1)
  assert.equal(r.json.result.state.pendingQuestions[0].questionId, qid)
  let res = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_q', questionId: qid, answers: [{ id: 'cua-system-input', selected: ['Nope'] }] })
  assert.equal(res.status, 400)
  res = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_q', questionId: qid, answers: [{ id: 'cua-system-input', selected: ['Allow'] }] })
  assert.equal(res.status, 200); assert.deepEqual(res.json.result, { questionId: qid, answered: true })
  assert.deepEqual(await pending, { answers: [{ id: 'cua-system-input', selected: ['Allow'] }] })
  await waitFor(() => sseText(stream).includes('event: question.resolved'))
  res = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_q', questionId: qid, answers: [{ id: 'cua-system-input', selected: ['Allow'] }] })
  assert.equal(res.status, 409); assert.equal(res.json.error.code, 'question/already_resolved')
  r = await rpc(runtime, token, 'session.history', { sessionId: 's_q' })
  assert.equal(r.json.result.state.pendingQuestions.length, 0)
  // reject path returns the exact reject option label to DSH
  const rejectPending = handler({ agent: { id: 's_q' }, questions }, async () => { throw new Error('desktop must not be asked') })
  await waitFor(() => runtime.approvals.pendingQuestions.size === 1)
  const rejectId = [...runtime.approvals.pendingQuestions.keys()][0]
  res = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_q', questionId: rejectId, answers: [{ id: 'cua-system-input', selected: ['Deny'] }] })
  assert.equal(res.status, 200)
  assert.deepEqual(await rejectPending, { answers: [{ id: 'cua-system-input', selected: ['Deny'] }] })
  res = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_q', questionId: 'q_missing', answers: [] })
  assert.equal(res.status, 404); assert.equal(res.json.error.code, 'question/not_found')
})

test('v2.0: direct phone<->PC file offers require receiver acceptance and default to Downloads', async t => {
  const { runtime, dsh, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const downloads = path.join(base, 'Downloads'); await fs.mkdir(downloads)
  runtime.ws.byId.set('r_downloads', { rootId: 'r_downloads', label: 'Downloads', rootReal: downloads })
  dsh.addSession('s_files', { title: 'Files', cwd: work })
  const { token, deviceId } = await pairDevice(runtime, { name: 'My Phone' })
  const clientOfferId = uuid()
  let r = await rpc(runtime, token, 'file.offer', { clientOfferId, name: 'report.txt', size: 123, relativeDir: 'docs' })
  assert.equal(r.status, 200)
  const offer = r.json.result.offer
  assert.equal(offer.direction, 'to_pc'); assert.equal(offer.state, 'pending'); assert.equal(offer.fromDeviceName, 'My Phone')
  assert.equal(runtime.fileOffers.pcPendingOffer().offerId, offer.offerId)
  const accepted = await runtime.fileOffers.acceptPc({ offerId: offer.offerId, keepDirectory: true })
  assert.equal(accepted.upload.rootId, 'r_downloads'); assert.equal(accepted.upload.path, 'docs/report.txt')
  r = await rpc(runtime, token, 'file.offerStatus', { offerId: offer.offerId })
  assert.equal(r.json.result.offer.state, 'accepted'); assert.equal(r.json.result.offer.upload.path, 'docs/report.txt')
  // default (no keepDirectory) puts the file directly in Downloads
  r = await rpc(runtime, token, 'file.offer', { clientOfferId: uuid(), name: 'flat.bin', size: 5, relativeDir: 'deep/dir' })
  const flat = r.json.result.offer
  const flatAccepted = await runtime.fileOffers.acceptPc({ offerId: flat.offerId })
  assert.equal(flatAccepted.upload.path, 'flat.bin')

  // PC -> phone: offer, phone accepts and receives a resumable download ticket.
  await fs.mkdir(path.join(work, 'docs'), { recursive: true })
  await fs.writeFile(path.join(work, 'docs', 'from-pc.txt'), 'hello phone')
  const rootId = runtime.ws.list()[0].rootId
  const pcOffer = (await runtime.fileOffers.offerFromPc({ rootId, path: 'docs/from-pc.txt', deviceId })).offer
  // The target phone must be named explicitly; unknown or missing devices are refused.
  await assert.rejects(() => runtime.fileOffers.offerFromPc({ rootId, path: 'docs/from-pc.txt' }),
    e => e.code === 'request/validation_failed')
  await assert.rejects(() => runtime.fileOffers.offerFromPc({ rootId, path: 'docs/from-pc.txt', deviceId: uuid() }),
    e => e.code === 'device/not_found')
  assert.equal(pcOffer.direction, 'to_phone'); assert.equal(pcOffer.relativeDir, 'docs'); assert.equal(pcOffer.size, 11)
  r = await rpc(runtime, token, 'file.offers', {})
  assert.equal(r.json.result.incoming.length, 1); assert.equal(r.json.result.incoming[0].offerId, pcOffer.offerId)
  r = await rpc(runtime, token, 'file.acceptOffer', { offerId: pcOffer.offerId })
  assert.equal(r.status, 200); assert.equal(r.json.result.offer.state, 'accepted')
  assert.equal(r.json.result.download.name, 'from-pc.txt'); assert.equal(r.json.result.download.size, 11)
  assert.equal(r.json.result.download.contentUrl.includes('/remote/transfers/'), true)
  r = await rpc(runtime, token, 'file.acceptOffer', { offerId: pcOffer.offerId })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'file/offer_not_pending')
  r = await rpc(runtime, token, 'file.offerStatus', { offerId: 'off_missing' })
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'file/offer_not_found')
})

test('approval bridge ownership, allow/reject, revocation and replacement token', async t => {
  const { runtime, dsh, base, work } = await setup()
  let runtime2
  t.after(async () => {
    await closeRuntime(runtime)
    if (runtime2) await closeRuntime(runtime2)
    await fs.rm(base, { recursive: true, force: true })
  })
  dsh.addSession('s_ap', { title: 'Approval test', cwd: work })
  const first = await pairDevice(runtime, { name: 'Pixel A' })
  const token = first.token, deviceId = first.deviceId
  const approvalHandler = dsh.ctx.handlersFor('approval/request')[0].handler
  // desktop ownership delegates untouched to next()
  let nextCalled = 0
  let out = await approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh' }, async () => { nextCalled++; return 'rejected' })
  assert.equal(out, 'rejected'); assert.equal(nextCalled, 1)
  assert.equal(runtime.approvals.pending.size, 0)
  // configure remote owner through control
  let r = await control(runtime, 'PUT', '/control/sessions/s_ap/approval-owner', { mode: 'remote', deviceId })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.approvalOwner, { mode: 'remote', deviceId })
  r = await control(runtime, 'GET', '/control/sessions/s_ap/approval-owner'); assert.deepEqual(r.json.result.approvalOwner, { mode: 'remote', deviceId })
  r = await control(runtime, 'PUT', '/control/sessions/s_ap/approval-owner', { mode: 'remote', deviceId: 'nope' }); assert.equal(r.status, 409)
  r = await control(runtime, 'PUT', '/control/sessions/missing/approval-owner', { mode: 'desktop' }); assert.equal(r.status, 404); assert.equal(r.json.error.code, 'session/not_found')
  let stream = await openSse(runtime, token, 's_ap')
  await waitFor(() => sseText(stream).includes('event: ready'))
  const abort = new AbortController()
  const pending = approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh', callId: 'call_1', reason: 'Run command', displayReason: { en: 'Run command', zh: '运行命令' }, signal: abort.signal }, async () => 'should-not-run')
  await waitFor(() => sseText(stream).includes('event: approval.requested'))
  let requested = parseSse(sseText(stream)).find(f => f.event === 'approval.requested')
  assert.equal(requested.id, undefined)
  const apr1 = requested.data.approvalId; assert.match(apr1, /^apr_[A-Za-z0-9_-]{22}$/)
  assert.equal(requested.data.sessionId, 's_ap'); assert.equal(requested.data.toolName, 'pwsh'); assert.equal(requested.data.callId, 'call_1')
  assert.deepEqual(requested.data.displayReason, { en: 'Run command', zh: '运行命令' })
  assert.equal(requested.data.expiresAt - requested.data.requestedAt, runtime.config.approvalTtlMs)
  // runtime snapshot is filtered to the owning device
  r = await rpc(runtime, token, 'session.history', { sessionId: 's_ap' })
  assert.equal(r.json.result.state.waitingForInput, true)
  assert.equal(r.json.result.state.pendingApprovals.length, 1); assert.equal(r.json.result.state.pendingApprovals[0].approvalId, apr1)
  assert.deepEqual(r.json.result.state.approvalOwner, { mode: 'remote', deviceId })
  const allowBody = { sessionId: 's_ap', approvalId: apr1, decision: 'allow' }
  const allowRid = uuid()
  r = await rpc(runtime, token, 'session.approveToolCall', allowBody, { requestId: allowRid })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result, { approvalId: apr1, outcome: 'allowed-once' })
  assert.equal(await pending, 'allowed-once'); assert.equal(abort.signal.aborted, false)
  await waitFor(() => sseText(stream).includes('event: approval.resolved'))
  const resolved = parseSse(sseText(stream)).filter(f => f.event === 'approval.resolved').at(-1)
  assert.equal(resolved.id, undefined); assert.equal(resolved.data.outcome, 'allowed-once'); assert.equal(resolved.data.resolvedBy, 'device')
  // same X-Request-Id retry replays 200; a new id cannot flip the decision
  r = await rpc(runtime, token, 'session.approveToolCall', allowBody, { requestId: allowRid }); assert.equal(r.status, 200); assert.equal(r.json.result.outcome, 'allowed-once')
  r = await rpc(runtime, token, 'session.approveToolCall', { ...allowBody, decision: 'reject' }, { requestId: allowRid }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'request/idempotency_conflict')
  r = await rpc(runtime, token, 'session.approveToolCall', { ...allowBody, decision: 'reject' }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'approval/already_resolved'); assert.equal(r.json.error.details.outcome, 'allowed-once')
  r = await rpc(runtime, token, 'session.history', { sessionId: 's_ap' })
  assert.equal(r.json.result.state.waitingForInput, false); assert.equal(r.json.result.state.pendingApprovals.length, 0)
  assert.equal(r.json.result.state.recentApprovalOutcomes.length, 1); assert.equal(r.json.result.state.recentApprovalOutcomes[0].outcome, 'allowed-once')
  // reject path
  const rejectPending = approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh' }, async () => 'should-not-run')
  await waitFor(() => runtime.approvals.pending.size === 1)
  const apr2 = [...runtime.approvals.pending.keys()][0]
  r = await rpc(runtime, token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: apr2, decision: 'reject' })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result, { approvalId: apr2, outcome: 'rejected' })
  assert.equal(await rejectPending, 'rejected')
  r = await rpc(runtime, token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: apr2, decision: 'allow' }); assert.equal(r.status, 409)
  r = await rpc(runtime, token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: 'apr_nope', decision: 'allow' }); assert.equal(r.status, 404); assert.equal(r.json.error.code, 'approval/not_found')
  r = await rpc(runtime, token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: apr2, decision: 'always' }); assert.equal(r.status, 400)
  // abort signal yields cancelled/aborted
  const ab = new AbortController()
  const aborted = approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh', signal: ab.signal }, async () => 'should-not-run')
  await waitFor(() => runtime.approvals.pending.size === 1)
  ab.abort()
  assert.equal(await aborted, 'cancelled')
  // pending approval + revoke: unavailable/revoked, SSE gets revoked and closes
  const pending3 = approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh' }, async () => 'should-not-run')
  await waitFor(() => runtime.approvals.pending.size === 1)
  const apr3 = [...runtime.approvals.pending.keys()][0]
  r = await control(runtime, 'POST', `/control/devices/${deviceId}/revoke`, {})
  assert.equal(r.status, 200); assert.equal(r.json.result.revoked, true); assert.equal(r.json.result.deviceId, deviceId)
  const revokedAt = r.json.result.revokedAt
  assert.equal(await pending3, 'unavailable')
  const rec3 = runtime.approvals.records.get(apr3)
  assert.equal(rec3.outcome, 'unavailable'); assert.equal(rec3.resolvedBy, 'revoked')
  await waitFor(() => stream.ended)
  const revFrames = parseSse(sseText(stream)); assert.ok(revFrames.some(f => f.event === 'approval.resolved' && f.data.outcome === 'unavailable' && f.data.resolvedBy === 'revoked'))
  assert.equal(revFrames.at(-1).event, 'revoked'); assert.equal(revFrames.at(-1).data.reason, 'device_revoked')
  stream.req.destroy()
  r = await control(runtime, 'GET', '/control/sessions/s_ap/approval-owner'); assert.deepEqual(r.json.result.approvalOwner, { mode: 'desktop' })
  r = await rpc(runtime, token, 'health', {}); assert.equal(r.status, 401); assert.equal(r.json.error.code, 'auth/invalid_token')
  r = await control(runtime, 'GET', '/control/devices?includeRevoked=true')
  assert.deepEqual(r.json.result.devices, []) // v1.2: revoked history is discarded, active pairings only
  r = await control(runtime, 'POST', `/control/devices/${deviceId}/revoke`, {}); assert.equal(r.status, 404); assert.equal(r.json.error.code, 'device/not_found')
  // re-pair the same deviceId -> new token/tokenId, old token never resurrects; another device cannot approve
  const second = await pairDevice(runtime, { name: 'Pixel A again', deviceId })
  assert.notEqual(second.token, token); assert.notEqual(second.tokenId, first.tokenId)
  r = await rpc(runtime, token, 'health', {}); assert.equal(r.status, 401)
  const third = await pairDevice(runtime, { name: 'Pixel B' })
  r = await control(runtime, 'GET', '/control/devices?includeRevoked=true')
  assert.equal(r.json.result.devices.length, 2)
  assert.equal(r.json.result.devices[0].revokedAt, null); assert.equal(r.json.result.devices[1].revokedAt, null)
  r = await control(runtime, 'PUT', '/control/sessions/s_ap/approval-owner', { mode: 'remote', deviceId })
  assert.equal(r.status, 200)
  const ownerStream = await openSse(runtime, second.token, 's_ap')
  const otherStream = await openSse(runtime, third.token, 's_ap')
  await waitFor(() => sseText(ownerStream).includes('event: ready') && sseText(otherStream).includes('event: ready'))
  const pending4 = approvalHandler({ agent: { id: 's_ap' }, toolName: 'pwsh' }, async () => 'should-not-run')
  await waitFor(() => sseText(ownerStream).includes('event: approval.requested'))
  assert.equal(sseText(otherStream).includes('approval.requested'), false)
  const apr4 = parseSse(sseText(ownerStream)).find(f => f.event === 'approval.requested').data.approvalId
  r = await rpc(runtime, third.token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: apr4, decision: 'allow' })
  assert.equal(r.status, 403); assert.equal(r.json.error.code, 'approval/not_owned'); assert.equal(r.json.error.details.ownerMode, 'remote')
  r = await rpc(runtime, third.token, 'session.history', { sessionId: 's_ap' })
  assert.equal(r.json.result.state.pendingApprovals.length, 0)
  r = await rpc(runtime, second.token, 'session.approveToolCall', { sessionId: 's_ap', approvalId: apr4, decision: 'allow' })
  assert.equal(r.status, 200); assert.equal(await pending4, 'allowed-once')
  await waitFor(() => sseText(ownerStream).includes('event: approval.resolved'))
  assert.equal(sseText(otherStream).includes('approval.resolved'), false)
  ownerStream.req.destroy(); otherStream.req.destroy()
  // revoke-all invalidates every active device and rotates auth generation
  const gen = runtime.store.data.authGeneration
  r = await control(runtime, 'POST', '/control/devices/revoke-all', {})
  assert.equal(r.status, 200); assert.equal(r.json.result.revokedCount, 2)
  assert.equal(runtime.store.data.authGeneration, gen + 1)
  for (const tok of [second.token, third.token]) {
    r = await rpc(runtime, tok, 'health', {}); assert.equal(r.status, 401)
  }
  r = await control(runtime, 'GET', '/control/devices'); assert.deepEqual(r.json.result.devices, [])
  r = await control(runtime, 'GET', '/control/sessions/s_ap/approval-owner'); assert.deepEqual(r.json.result.approvalOwner, { mode: 'desktop' })
})

test('v2.1: desktop floating window uploads picked/dropped files to the private outbox and offers them to the phone', async t => {
  const dsh = new FakeDsh()
  const web = { port: 0, register(route) { this.route = route; return () => {} } }
  dsh.services.set('webServer', web)
  const { runtime, base, work, data } = await setup({ maxUploadBytes: 64 }, dsh)
  const servers = []
  t.after(async () => {
    for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch {} }
    await closeRuntime(runtime)
    await fs.rm(base, { recursive: true, force: true })
  })
  assert.equal(web.route.path, '/boost-connecter/api')
  assert.equal(web.route.kind, 'prefix')
  const owner = { principal: { kind: 'owner' }, interactions: 'answer', signal: { aborted: false } }
  const bridge = http.createServer((req, res) => { void web.route.handler(req, res, owner) })
  servers.push(bridge)
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve))
  const bridgePort = bridge.address().port
  const api = '/boost-connecter/api'
  const outboxDir = runtime.fileOffers.outboxDir
  assert.equal(typeof outboxDir, 'string')
  assert.deepEqual(await fs.readdir(outboxDir), [])

  // The target phone must be named explicitly: without it, or with an unknown id, nothing is staged.
  let r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/upload?name=a.txt`, { 'Content-Type': 'application/octet-stream' }, 'hello')
  assert.equal(r.status, 400); assert.equal(r.json.error.code, 'request/validation_failed')
  assert.deepEqual(await fs.readdir(outboxDir), [])
  r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/upload?name=a.txt&deviceId=${uuid()}`, { 'Content-Type': 'application/octet-stream' }, 'hello')
  assert.equal(r.status, 404); assert.equal(r.json.error.code, 'device/not_found')
  assert.deepEqual(await fs.readdir(outboxDir), [])

  const { token, deviceId } = await pairDevice(runtime, { name: 'My Phone' })
  const payload = Buffer.from('dropped file bytes — 你好，手机 📱', 'utf8')
  assert.ok(payload.length <= 64)
  r = await httpRequest(bridgePort, 'POST',
    `${api}/file-offer/upload?name=${encodeURIComponent('..\\evil\\报告 final?.txt')}&deviceId=${deviceId}`,
    { 'Content-Type': 'application/octet-stream' }, payload)
  assert.equal(r.status, 200); assert.equal(r.json.ok, true)
  const offer = r.json.result.offer
  assert.equal(offer.direction, 'to_phone'); assert.equal(offer.state, 'pending')
  assert.equal(offer.name, '报告 final_.txt'); assert.equal(offer.size, payload.length); assert.equal(offer.relativeDir, '')

  // Bytes land only in the private outbox, never inside the user's workspace roots.
  const stagedDirs = await fs.readdir(outboxDir)
  assert.equal(stagedDirs.length, 1)
  assert.equal(await fs.readFile(path.join(outboxDir, stagedDirs[0], offer.name), 'utf8'), payload.toString('utf8'))
  assert.deepEqual(await fs.readdir(work), [])

  // The floating window polls this owner-only list for live offer state.
  r = await httpRequest(bridgePort, 'GET', `${api}/file-offer/outgoing`)
  assert.equal(r.status, 200)
  assert.equal(r.json.result.maxUploadBytes, 64)
  assert.equal(r.json.result.items.length, 1)
  assert.equal(r.json.result.items[0].offerId, offer.offerId)
  assert.equal(r.json.result.items[0].state, 'pending')
  assert.equal(r.json.result.items[0].targetDeviceId, deviceId)
  assert.deepEqual(r.json.result.receiving, [])

  // The hidden staging root is not reachable through phone-facing workspace RPCs.
  let phone = await rpc(runtime, token, 'workspace.list', {})
  assert.equal(phone.json.result.roots.some(x => x.rootId === runtime.fileOffers.outboxRootId), false)
  phone = await rpc(runtime, token, 'workspace.list', { rootId: runtime.fileOffers.outboxRootId })
  assert.equal(phone.status, 404); assert.equal(phone.json.error.code, 'workspace/root_not_found')
  phone = await rpc(runtime, token, 'workspace.delete', { rootId: runtime.fileOffers.outboxRootId, path: 'x', recursive: true })
  assert.equal(phone.status, 404); assert.equal(phone.json.error.code, 'workspace/root_not_found')
  phone = await rpc(runtime, token, 'workspace.rename', { rootId: runtime.fileOffers.outboxRootId, from: 'a', to: 'b' })
  assert.equal(phone.status, 404)

  // The phone sees the same offer shape as before, accepts and downloads the exact bytes.
  phone = await rpc(runtime, token, 'file.offers', {})
  assert.equal(phone.json.result.incoming.length, 1)
  assert.equal(phone.json.result.incoming[0].offerId, offer.offerId)
  phone = await rpc(runtime, token, 'file.acceptOffer', { offerId: offer.offerId })
  assert.equal(phone.status, 200)
  const dl = phone.json.result.download
  assert.equal(dl.size, payload.length)
  // Accepted, not yet fetched: the floating window can show 0 % progress.
  r = await httpRequest(bridgePort, 'GET', `${api}/file-offer/outgoing`)
  assert.equal(r.json.result.items[0].state, 'accepted')
  assert.equal(r.json.result.items[0].transfer.state, 'starting')
  assert.equal(r.json.result.items[0].transfer.total, payload.length)
  assert.equal(r.json.result.items[0].transfer.percent, 0)
  const content = await httpRequest(runtime.lan.port, 'GET', dl.contentUrl, { Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1', 'X-Request-Id': uuid() })
  assert.equal(content.status, 200); assert.deepEqual(content.raw, payload)
  r = await httpRequest(bridgePort, 'GET', `${api}/file-offer/outgoing`)
  assert.equal(r.json.result.items[0].state, 'accepted')
  assert.equal(r.json.result.items[0].transfer.state, 'done')
  assert.equal(r.json.result.items[0].transfer.percent, 100)
  assert.equal(r.json.result.items[0].transfer.transferred, payload.length)
  assert.equal(r.json.result.items[0].transfer.bytesPerSecond, 0)

  // Oversized uploads are rejected up front and leave no staging directory behind.
  const before = (await fs.readdir(outboxDir)).sort()
  r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/upload?name=big.bin&deviceId=${deviceId}`, { 'Content-Type': 'application/octet-stream' }, Buffer.alloc(65, 1))
  assert.equal(r.status, 413); assert.equal(r.json.error.code, 'request/too_large')
  assert.deepEqual((await fs.readdir(outboxDir)).sort(), before)

  // A second file: when the phone rejects it the staged bytes are removed immediately.
  r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/upload?name=second.txt&deviceId=${deviceId}`, { 'Content-Type': 'application/octet-stream' }, Buffer.from('second file'))
  assert.equal(r.status, 200)
  const secondOffer = r.json.result.offer
  assert.notEqual(secondOffer.offerId, offer.offerId)
  assert.equal((await fs.readdir(outboxDir)).length, 2)
  phone = await rpc(runtime, token, 'file.rejectOffer', { offerId: secondOffer.offerId })
  assert.equal(phone.status, 200); assert.equal(phone.json.result.offer.state, 'rejected')
  assert.equal((await fs.readdir(outboxDir)).length, 1)
  r = await httpRequest(bridgePort, 'GET', `${api}/file-offer/outgoing`)
  assert.equal(r.json.result.items.find(x => x.offerId === secondOffer.offerId).state, 'rejected')

  // A third file: the desktop can withdraw an unanswered request from the floating window.
  r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/upload?name=third.txt&deviceId=${deviceId}`, { 'Content-Type': 'application/octet-stream' }, Buffer.from('third'))
  assert.equal(r.status, 200)
  const thirdOffer = r.json.result.offer
  assert.equal((await fs.readdir(outboxDir)).length, 2)
  r = await httpRequest(bridgePort, 'POST', `${api}/file-offer/cancel`, { 'Content-Type': 'application/json' }, { offerId: thirdOffer.offerId })
  assert.equal(r.status, 200); assert.equal(r.json.result.offer.state, 'cancelled')
  assert.equal((await fs.readdir(outboxDir)).length, 1)
  phone = await rpc(runtime, token, 'file.offers', {})
  assert.equal(phone.json.result.incoming.some(x => x.offerId === thirdOffer.offerId), false)
  phone = await rpc(runtime, token, 'file.acceptOffer', { offerId: thirdOffer.offerId })
  assert.equal(phone.status, 409); assert.equal(phone.json.error.code, 'file/offer_not_pending')

  // Accepted bytes stay for the download-ticket lifetime, even past the offer TTL,
  // and are swept once that lifetime is over.
  const rec = runtime.fileOffers.offers()[offer.offerId]
  assert.equal(rec.state, 'accepted')
  assert.ok(rec.stagedUntil > runtime.fileOffers.now() + 60 * 60_000)
  rec.expiresAt = 0
  await runtime.fileOffers.cleanupExpired()
  assert.equal(rec.state, 'accepted')
  assert.equal((await fs.readdir(outboxDir)).length, 1)
  rec.stagedUntil = 0
  await runtime.fileOffers.cleanupExpired()
  assert.deepEqual(await fs.readdir(outboxDir), [])
})

test('v2.2: agent ask_user questions are shown on the phone even when approvals stay on the desktop', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token } = await pairDevice(runtime, { name: 'Phone Q' })
  const agent = { id: 's_ask' }
  const handler = dsh.ctx.handlersFor('user-questions/request')[0].handler
  let nextCalled = 0
  // No approval owner is configured: the session is desktop-owned for approvals.
  const pending = handler({
    agent,
    questions: [
      { id: 'q_env', header: '环境', question: '在哪个环境运行？', multiSelect: false, options: [{ label: '开发' }, { label: '生产', description: '线上' }] },
      { id: 'q_note', question: '还有什么要注意的？' },
    ],
    wait: { callId: 'call_ask_1' },
  }, async () => { nextCalled++; return { answers: [] } })
  await waitFor(() => runtime.approvals.pendingQuestions.size === 1)
  assert.equal(nextCalled, 0)
  let r = await rpc(runtime, token, 'questions.pending', {})
  assert.equal(r.status, 200); assert.equal(r.json.result.items.length, 1)
  const q = r.json.result.items[0]
  assert.equal(q.sessionId, 's_ask'); assert.equal(q.questions.length, 2)
  assert.equal(q.questions[0].multiSelect, undefined); assert.equal(q.questions[0].options[1].description, '线上')
  assert.equal(q.questions[1].options, undefined)
  // Free-form questions accept custom text; multiple questions are answered in one batch.
  r = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_ask', questionId: q.questionId, answers: [
    { id: 'q_env', selected: ['开发'] }, { id: 'q_note', selected: [], custom: '记得备份' },
  ] })
  assert.equal(r.status, 200); assert.deepEqual(r.json.result, { questionId: q.questionId, answered: true })
  assert.deepEqual(await pending, { answers: [
    { id: 'q_env', selected: ['开发'] }, { id: 'q_note', selected: [], custom: '记得备份' },
  ] })
  r = await rpc(runtime, token, 'questions.pending', {})
  assert.deepEqual(r.json.result.items, [])
})

test('v2.2: a timed ask_user_question that times out stays answerable and delivers the late answer', async t => {
  const { runtime, dsh, base } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token } = await pairDevice(runtime, { name: 'Phone Q2' })
  const handler = dsh.ctx.handlersFor('user-questions/request')[0].handler
  const ac = new AbortController()
  const agent = { id: 's_timed' }
  let nextCalled = 0
  const waitResult = handler({
    agent,
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }],
    signal: ac.signal, wait: { callId: 'call_timed_1', timed: true },
  }, async () => { nextCalled++; return { answers: [] } })
  await waitFor(() => runtime.approvals.pendingQuestions.size === 1)
  let r = await rpc(runtime, token, 'questions.pending', {})
  const questionId = r.json.result.items[0].questionId
  assert.equal(nextCalled, 0)
  // DSH's timed foreground wait expires: the handler rejects with its reason
  // (the tool turns that into its `pending` result) while the phone keeps the card.
  const timeoutReason = Object.assign(new Error('ask_user_question timed out before the user answered'), { name: 'UserQuestionError', code: 'ASK_TIMED_OUT' })
  ac.abort(timeoutReason)
  await assert.rejects(waitResult, e => e === timeoutReason)
  r = await rpc(runtime, token, 'questions.pending', {})
  assert.equal(r.json.result.items.length, 1); assert.equal(r.json.result.items[0].continued, true)
  // A late phone answer goes through the user-questions service with the original agent + callId.
  const delivered = []
  runtime.approvals.getUserQuestions = () => ({ answer(a, callId, payload) { delivered.push({ a, callId, payload }); return true } })
  r = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_timed', questionId, answers: [{ id: 'q1', selected: ['继续'] }] })
  assert.equal(r.status, 200)
  assert.equal(delivered.length, 1); assert.equal(delivered[0].callId, 'call_timed_1'); assert.equal(delivered[0].a, agent)
  assert.deepEqual(delivered[0].payload, { answers: [{ id: 'q1', selected: ['继续'] }] })
  r = await rpc(runtime, token, 'questions.pending', {}); assert.deepEqual(r.json.result.items, [])
  r = await rpc(runtime, token, 'session.answerQuestion', { sessionId: 's_timed', questionId, answers: [{ id: 'q1', selected: ['继续'] }] })
  assert.equal(r.status, 409); assert.equal(r.json.error.code, 'question/already_resolved')
})

test('v2.2: transfer snapshots expose percent and speed for uploads and downloads', async t => {
  const { runtime, base, work } = await setup()
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token, deviceId } = await pairDevice(runtime, { name: 'Phone P' })
  const downloads = path.join(base, 'Downloads'); await fs.mkdir(downloads)
  runtime.ws.byId.set('r_downloads', { rootId: 'r_downloads', label: 'Downloads', rootReal: downloads })

  // Phone -> PC: an accepted offer whose upload advances chunk by chunk.
  let r = await rpc(runtime, token, 'file.offer', { clientOfferId: uuid(), name: 'progress.bin', size: 6 })
  const offer = r.json.result.offer
  const accepted = await runtime.fileOffers.acceptPc({ offerId: offer.offerId })
  r = await rpc(runtime, token, 'workspace.upload', { clientUploadId: uuid(), rootId: accepted.upload.rootId, path: accepted.upload.path, size: 6, conflictPolicy: 'rename' })
  assert.equal(r.status, 200)
  const transferId = r.json.result.transferId
  let receiving = runtime.fileOffers.activeReceives()
  assert.equal(receiving.length, 1); assert.equal(receiving[0].percent, 0); assert.equal(receiving[0].state, 'starting')
  assert.equal(receiving[0].bytesPerSecond, 0); assert.equal(receiving[0].fromDeviceName, 'Phone P')
  await runtime.transfers.putChunk(deviceId, transferId, { body: Buffer.from('abc'), contentRange: 'bytes 0-2/6' })
  receiving = runtime.fileOffers.activeReceives()
  assert.equal(receiving[0].percent, 50); assert.equal(receiving[0].transferred, 3); assert.equal(receiving[0].total, 6)
  assert.equal(receiving[0].state, 'active'); assert.equal(typeof receiving[0].bytesPerSecond, 'number')
  await runtime.transfers.putChunk(deviceId, transferId, { body: Buffer.from('def'), contentRange: 'bytes 3-5/6' })
  const done = await runtime.transfers.completeUpload(deviceId, transferId)
  assert.equal(done.state, 'completed')
  receiving = runtime.fileOffers.activeReceives()
  assert.equal(receiving[0].percent, 100); assert.equal(receiving[0].state, 'done'); assert.equal(receiving[0].bytesPerSecond, 0)

  // PC -> phone: the LAN content response feeds the download snapshot.
  await fs.writeFile(path.join(work, 'big.bin'), Buffer.alloc(300_000, 7))
  const rootId = runtime.ws.list()[0].rootId
  const send = (await runtime.fileOffers.offerFromPc({ rootId, path: 'big.bin', deviceId })).offer
  r = await rpc(runtime, token, 'file.acceptOffer', { offerId: send.offerId })
  const dl = r.json.result.download
  const content = await httpRequest(runtime.lan.port, 'GET', dl.contentUrl, { Authorization: `Bearer ${token}`, 'X-Boost-Protocol': '1', 'X-Request-Id': uuid() })
  assert.equal(content.status, 200); assert.equal(content.raw.length, 300_000)
  const listed = runtime.fileOffers.outgoingPcOffers().find(o => o.offerId === send.offerId)
  assert.equal(listed.transfer.state, 'done'); assert.equal(listed.transfer.percent, 100)
  assert.equal(listed.transfer.transferred, 300_000); assert.equal(listed.transfer.total, 300_000)
  assert.equal(listed.transfer.bytesPerSecond, 0)
})

test('v2.3: desktop notifications pull per device, cover files, and summarise a finished turn via the model', async t => {
  const dsh = new FakeDsh()
  const llmCalls = []
  dsh.services.get('llm').stream = async function* (options) {
    llmCalls.push(options)
    yield { type: 'text-delta', text: '已完成代码改动，' }
    yield { type: 'text-delta', text: '建议下一步验证。' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const { runtime, base, work } = await setup({}, dsh)
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const { token, deviceId } = await pairDevice(runtime, { name: 'Notify Phone' })
  let r = await rpc(runtime, token, 'notifications.pull', {})
  assert.equal(r.status, 200); assert.deepEqual(r.json.result.items, []); const cursor0 = r.json.result.cursor

  // Phone -> PC file offer notifies all active devices; PC -> phone only the target device.
  await rpc(runtime, token, 'file.offer', { clientOfferId: uuid(), name: 'report.pdf', size: 2048 })
  r = await rpc(runtime, token, 'notifications.pull', { afterSeq: cursor0 })
  assert.equal(r.json.result.items.length, 1)
  assert.equal(r.json.result.items[0].kind, 'file'); assert.match(r.json.result.items[0].body, /report\.pdf/)
  await fs.writeFile(path.join(work, 'pic.png'), Buffer.from('x'))
  const rootId = runtime.ws.list()[0].rootId
  await runtime.fileOffers.offerFromPc({ rootId, path: 'pic.png', deviceId })
  r = await rpc(runtime, token, 'notifications.pull', { afterSeq: cursor0 })
  assert.equal(r.json.result.items.length, 2)
  assert.equal(r.json.result.items[1].title, '电脑想发送文件')
  assert.equal(r.json.result.items[1].deviceId, undefined)

  // A finished turn becomes a short AI-summarised notification.
  const cursor1 = r.json.result.cursor
  dsh.addSession('s_turn', { title: '代码修复', cwd: work })
  dsh.appendRaw('s_turn', 'assistant/message', { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: '我修复了登录页的错误，并补充了自动化测试。' }] } }, { emit: false })
  dsh.appendRaw('s_turn', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(async () => {
    const x = await rpc(runtime, token, 'notifications.pull', { afterSeq: cursor1 })
    return x.json.result.items.some(n => n.kind === 'turn')
  })
  r = await rpc(runtime, token, 'notifications.pull', { afterSeq: cursor1 })
  const turnNote = r.json.result.items.find(n => n.kind === 'turn')
  assert.equal(turnNote.title, '对话已完成 · 代码修复')
  assert.equal(turnNote.body, '已完成代码改动，建议下一步验证。')
  assert.equal(turnNote.sessionId, 's_turn')
  assert.equal(llmCalls.length, 1)
  assert.equal(llmCalls[0].provider, 'deepseek'); assert.equal(llmCalls[0].model, 'deepseek-chat')
  assert.match(llmCalls[0].messages[0].content[0].text, /登录页的错误/)

  // Another phone gets its own stream, not this phone's notifications.
  const other = await pairDevice(runtime, { name: 'Other Phone' })
  r = await rpc(runtime, other.token, 'notifications.pull', { afterSeq: 0 })
  assert.equal(r.json.result.items.some(n => n.title.includes('代码修复')), false)
})

test('health exposes the paired computer avatar best-effort (v2.4.0)', async t => {
  const { runtime, base } = await setup({ hubAvatar: { get: async () => ({ version: 'v1', dataUrl: 'data:image/png;base64,AA==' }) } })
  t.after(async () => { await closeRuntime(runtime); await fs.rm(base, { recursive: true, force: true }) })
  const phone = await pairDevice(runtime)
  let r = await rpc(runtime, phone.token, 'health')
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.result.hub.avatar, { version: 'v1', dataUrl: 'data:image/png;base64,AA==' })
  assert.equal(r.json.result.hub.deviceId, runtime.store.data.hub.deviceId)

  // A failing provider must never break health or leak an error.
  runtime.lan.avatar = { get: async () => { throw new Error('registry unavailable') } }
  r = await rpc(runtime, phone.token, 'health')
  assert.equal(r.status, 200)
  assert.equal(r.json.result.hub.avatar, undefined)
  r = await rpc(runtime, phone.token, 'health')
  assert.equal(r.status, 200)
})
