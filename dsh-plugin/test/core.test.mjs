import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  PERMANENT_RE, PAIR_RE, CONTROL_RE, computeSas, newPermanentToken, newPairTicket,
  newControlToken, newPairId, tokenScope, parseBearer, parseCursor, sameToken, hashToken,
} from '../src/auth.js'
import { normalizeDurableEvent, truncateUtf8 } from '../src/normalizer.js'
import { validateWirePath, Workspaces, etagFromStats, isWithin } from '../src/paths.js'
import { WorkspaceRpc } from '../src/workspace.js'
import { normalizeConfig } from '../src/constants.js'
import { ApprovalBridge } from '../src/approvals.js'
import { tempDir } from './helpers.mjs'

test('fixed token and SAS vectors from appendix A.1', () => {
  const secret = Buffer.from(Array.from({ length: 72 }, (_, i) => i))
  const perm = newPermanentToken(secret)
  assert.equal(perm.token.length, 114)
  assert.match(perm.token, PERMANENT_RE)
  const pairId = Buffer.from(Array.from({ length: 12 }, (_, i) => 0x11 + i)).toString('base64url')
  assert.equal(pairId, 'ERITFBUWFxgZGhsc')
  assert.equal(computeSas(pairId, `dshp1.${pairId}.${secret.toString('base64url')}`), '393671')
  const pair = newPairTicket(newPairId())
  assert.equal(pair.token.length, 119); assert.match(pair.token, PAIR_RE)
  const control = newControlToken()
  assert.equal(control.length, 102); assert.match(control, CONTROL_RE)
  assert.equal(tokenScope(perm.token), 'permanent')
  assert.equal(tokenScope(pair.token), 'pair')
  assert.equal(tokenScope(control), 'control')
  assert.equal(tokenScope('garbage'), 'malformed')
  assert.deepEqual(parseBearer(undefined), { missing: true })
  assert.deepEqual(parseBearer('Basic abc'), { invalid: true })
  assert.equal(parseBearer('bearer ' + perm.token).token, perm.token)
  assert.equal(sameToken(perm.token, perm.token), true)
  assert.equal(sameToken(perm.token, perm.token + 'x'), false)
  assert.notEqual(hashToken(perm.token), perm.token)
  assert.equal(parseCursor(`ep_${'A'.repeat(16)}:12`).seq, 12)
  assert.equal(parseCursor('bad'), null)
  const ids = new Set(); for (let i = 0; i < 100; i++) ids.add(newPermanentToken().tokenId)
  assert.equal(ids.size, 100)
})

test('normalizer maps only the seven durable types and truncates deterministically', () => {
  const raw = (type, data) => ({ type, time: 1770000000000, data })
  assert.equal(normalizeDurableEvent(raw('step/start', { turn: 1, step: 1 }), 's', 1), null)
  assert.equal(normalizeDurableEvent(raw('approval/asked', {}), 's', 1), null)
  const start = normalizeDurableEvent(raw('turn/start', { turn: 2 }), 's', 1)
  assert.deepEqual(start, { seq: 1, sessionId: 's', type: 'turn.started', ts: 1770000000000, data: { turn: 2 } })
  const end = normalizeDurableEvent(raw('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }), 's', 2)
  assert.deepEqual(end.data, { turn: 2, reason: 'aborted', abortCause: 'user' })
  const err = normalizeDurableEvent(raw('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'x', code: 'E' } } }), 's', 2)
  assert.deepEqual(err.data, { turn: 2, reason: 'error', error: { message: 'x', code: 'E' } })
  const user = normalizeDurableEvent(raw('user/message', {
    id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image', attachment: { name: 'a.png', mediaType: 'image/png', bytes: 3 } }],
    source: { kind: 'user', rpcId: 'rpc1' },
  }), 's', 3)
  assert.equal(user.type, 'message.user')
  assert.equal(user.data.clientMessageId, 'rpc1')
  assert.deepEqual(user.data.content[1], { type: 'attachment', kind: 'image', name: 'a.png', mediaType: 'image/png', bytes: 3 })
  for (const kind of ['runtime-context', 'skill-catalog', 'time-context', 'agent-message', 'subagent-settled', 'ptc-mode', 'retry', 'system-prompt']) {
    assert.equal(normalizeDurableEvent(raw('user/message', {
      id: 'hidden', role: 'user', content: [{ type: 'text', text: '<system-reminder>private</system-reminder>' }],
      source: { kind },
    }), 's', 3), null, `non-user source ${kind} must never cross to the phone`)
  }
  const assistant = normalizeDurableEvent(raw('assistant/message', {
    turn: 1, step: 2, message: { id: 'm2', content: [{ type: 'text', text: 'ok' }, { type: 'reasoning', text: 'why' }, { type: 'tool-call', id: 'x' }] },
    usage: { inputTokens: 3, outputTokens: 4, bogus: 9 }, interrupted: true,
  }), 's', 4)
  assert.deepEqual(assistant.data.content, [{ type: 'text', text: 'ok' }, { type: 'reasoning', text: 'why' }])
  assert.deepEqual(assistant.data.usage, { inputTokens: 3, outputTokens: 4 })
  assert.equal(assistant.data.interrupted, true)
  assert.deepEqual(normalizeDurableEvent(raw('assistant/attempt', { turn: 1, step: 2 }), 's', 5).type, 'assistant.attempt_abandoned')
  const call = normalizeDurableEvent(raw('tool/call', { callId: 'c', name: 'pwsh', arguments: 'x'.repeat(70000), turn: 1, step: 2 }), 's', 6)
  assert.equal(call.data.argumentsTruncated, true); assert.equal(Buffer.byteLength(call.data.arguments), 65536)
  const result = normalizeDurableEvent(raw('tool/result', {
    turn: 1, step: 2, message: { toolCallId: 'c', isError: true, content: [{ type: 'text', text: 'bad' }, { type: 'image' }] }, error: { name: 'E', code: 'C', reason: 'R', extra: 'x' },
  }), 's', 7)
  assert.deepEqual(result.data, { callId: 'c', turn: 1, step: 2, isError: true, content: [{ type: 'text', text: 'bad\n[image result]' }], error: { name: 'E', code: 'C', reason: 'R' } })
  const cut = truncateUtf8('你好世界', 7); assert.equal(Buffer.byteLength(cut.text), 6); assert.equal(cut.truncated, true)
})

test('wire path validation rejects traversal, absolute, Windows and control forms', () => {
  for (const bad of ['/etc/passwd', '../secret', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'C:\\Windows\\win.ini', 'C:foo', '//srv/share',
    'a\u0000b', 'a\nb', 'CON', 'nul.txt', 'com1.log', 'foo:stream', 'trail.', 'trail ', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b',
    '%2e%2e%2fsecret', '..%2fsecret', 'a%5cb']) {
    assert.throws(() => validateWirePath(bad), e => e.code === 'workspace/invalid_path', `expected reject: ${JSON.stringify(bad)}`)
  }
  for (const good of ['docs', 'docs/readme.md', '目录/文件.txt', 'a.b', 'name with space.txt']) {
    assert.ok(Array.isArray(validateWirePath(good)), `expected accept: ${good}`)
  }
  assert.throws(() => validateWirePath(''), e => e.code === 'workspace/invalid_path')
  assert.deepEqual(validateWirePath('', { allowEmpty: true }), [])
  assert.equal(isWithin('C:\\root', 'C:\\root-evil\\x'), false)
  assert.equal(isWithin('/root', '/root/a'), true)
  assert.equal(isWithin('/root', '/root'), true)
  assert.equal(validateWirePath('C:foo', { windows: false }).length, 1)
})

test('workspace canonical checks, symlink refusal, delete/rename/list safety and ETag', async () => {
  const base = await tempDir()
  const rootDir = path.join(base, 'root')
  const sibling = path.join(base, 'root-evil')
  const outside = path.join(base, 'outside')
  await fs.mkdir(path.join(rootDir, 'docs'), { recursive: true })
  await fs.mkdir(sibling); await fs.mkdir(outside)
  await fs.writeFile(path.join(rootDir, 'docs', 'a.txt'), 'alpha')
  await fs.writeFile(path.join(rootDir, 'z.txt'), 'z')
  await fs.writeFile(path.join(rootDir, 'b.txt'), 'b')
  await fs.writeFile(path.join(sibling, 'secret'), 'nope')
  await fs.writeFile(path.join(outside, 'secret.txt'), 'outside-secret')
  const ws = await Workspaces.create([rootDir], { fs: fs })
  assert.equal(ws.roots.length, 1)
  assert.equal(ws.roots[0].label, 'root')
  const root = ws.roots[0]
  const listing = await ws.listDirectory(root, '')
  assert.deepEqual(listing.entries.map(e => e.name), ['docs', 'b.txt', 'z.txt'])
  assert.equal(listing.entries[1].etag, etagFromStats(await fs.stat(path.join(rootDir, 'b.txt'), { bigint: true })))
  await assert.rejects(() => ws.readTarget(root, '../root-evil/secret'), e => e.code === 'workspace/invalid_path')
  const rpc = new WorkspaceRpc(ws)
  await assert.rejects(() => rpc.delete({ rootId: root.rootId, path: '' }), e => e.code === 'workspace/invalid_path')
  await assert.rejects(() => rpc.rename({ rootId: root.rootId, from: '', to: 'x' }), e => e.code === 'workspace/invalid_path')
  await assert.rejects(() => rpc.rename({ rootId: root.rootId, from: 'b.txt', to: '' }), e => e.code === 'workspace/invalid_path')
  assert.deepEqual(await rpc.rename({ rootId: root.rootId, from: 'b.txt', to: 'docs/a.txt', overwrite: false }).catch(e => e.code), 'workspace/already_exists')
  assert.equal((await rpc.rename({ rootId: root.rootId, from: 'b.txt', to: 'b.txt' })).renamed, false)
  assert.equal((await rpc.rename({ rootId: root.rootId, from: 'b.txt', to: 'docs/a.txt', overwrite: true })).renamed, true)
  assert.equal(await fs.readFile(path.join(rootDir, 'docs', 'a.txt'), 'utf8'), 'b')
  assert.equal((await rpc.delete({ rootId: root.rootId, path: 'docs', recursive: true })).deleted, true)
  await fs.mkdir(path.join(rootDir, 'nonempty')); await fs.writeFile(path.join(rootDir, 'nonempty', 'x'), 'x')
  await assert.rejects(() => rpc.delete({ rootId: root.rootId, path: 'nonempty' }), e => e.code === 'workspace/not_empty')
  assert.equal((await rpc.delete({ rootId: root.rootId, path: 'nonempty', recursive: true })).deleted, true)
  assert.equal((await rpc.delete({ rootId: root.rootId, path: 'nonempty' })).deleted, false)

  // Symlinks: creation may be unavailable on a non-developer Windows box; the skip is explicit.
  let symlinkOk = true
  try {
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(rootDir, 'link-out.txt'), 'file')
    await fs.symlink(outside, path.join(rootDir, 'dir-out'), 'junction')
  } catch { symlinkOk = false }
  if (symlinkOk) {
    const list2 = await ws.listDirectory(root, '')
    assert.equal(list2.entries.some(e => e.name === 'link-out.txt' || e.name === 'dir-out'), false)
    await assert.rejects(() => ws.readTarget(root, 'link-out.txt'), e => e.code === 'workspace/path_forbidden')
    await assert.rejects(() => ws.readTarget(root, 'dir-out/secret.txt'), e => e.code === 'workspace/path_forbidden')
    await assert.rejects(() => ws.createTarget(root, 'link-out.txt'), e => e.code === 'workspace/symlink_not_allowed')
    await assert.rejects(() => ws.createTarget(root, 'dir-out/new.txt'), e => e.code === 'workspace/path_forbidden')
    await assert.rejects(() => ws.parentTarget(root, 'link-out.txt/child'), e => e.code === 'workspace/path_forbidden')
    await assert.rejects(() => rpc.rename({ rootId: root.rootId, from: 'link-out.txt', to: 'x.txt' }), e => e.code === 'workspace/symlink_not_allowed')
    await assert.rejects(() => rpc.rename({ rootId: root.rootId, from: 'z.txt', to: 'link-out.txt', overwrite: true }), e => e.code === 'workspace/symlink_not_allowed')
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside-secret')
    assert.equal((await rpc.delete({ rootId: root.rootId, path: 'link-out.txt' })).deleted, true)
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside-secret')
    assert.equal((await rpc.delete({ rootId: root.rootId, path: 'dir-out' })).deleted, true)
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside-secret')
  }
  await fs.rm(base, { recursive: true, force: true })
})

test('config normalizes limits and clamps approval TTL into the published range', () => {
  const cfg = normalizeConfig({ approvalTtlMs: 1, eventRingSize: 7, maxUploadBytes: 5 }, { defaultDir: 'x', hostname: 'host' })
  assert.equal(cfg.approvalTtlMs, 15000)
  assert.equal(cfg.eventRingSize, 7)
  assert.equal(cfg.maxUploadBytes, 5)
  assert.equal(cfg.healthLimits.approvalTtlMs, 15000)
  assert.deepEqual(cfg.workspaceRoots, ['x'])
})

test('approval timeout fails closed as unavailable/timeout and is recorded', async () => {
  const frames = []
  const events = { broadcastEphemeral: (sessionId, frame) => frames.push(frame) }
  const store = { data: { devices: [{ deviceId: 'd1', revokedAt: null, generation: 1 }], authGeneration: 1 } }
  const bridge = new ApprovalBridge({ store, events, config: { approvalTtlMs: 25 } })
  bridge.setOwner('s1', { mode: 'remote', deviceId: 'd1' })
  let nextCalled = 0
  const outcome = await bridge.handleRequest({ agent: { id: 's1' }, toolName: 'pwsh' }, async () => { nextCalled++; return 'rejected' })
  assert.equal(outcome, 'unavailable'); assert.equal(nextCalled, 0)
  assert.equal(frames[0].type, 'approval.requested')
  assert.equal(frames.at(-1).type, 'approval.resolved'); assert.equal(frames.at(-1).outcome, 'unavailable'); assert.equal(frames.at(-1).resolvedBy, 'timeout')
  const view = bridge.runtimeView('s1', 'd1', { active: true, running: true, pendingInput: [] })
  assert.deepEqual(view.pendingApprovals, [])
  assert.equal(view.recentApprovalOutcomes.length, 1)
  assert.equal(view.recentApprovalOutcomes[0].outcome, 'unavailable')
  assert.throws(() => bridge.approve('d1', { sessionId: 's1', approvalId: frames[0].approvalId, decision: 'allow' }), e => e.code === 'approval/already_resolved')
})
