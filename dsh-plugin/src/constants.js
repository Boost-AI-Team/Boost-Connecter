import os from 'node:os'

export const VERSION = '0.1.0'
export const DSH_VERSION = '0.3.0-rc.5'

export const HEALTH_LIMIT_KEYS = [
  'maxJsonBodyBytes', 'maxMessageUtf8Bytes', 'maxHistoryLimit', 'defaultHistoryLimit',
  'maxSessionListLimit', 'defaultSessionListLimit', 'maxListLimit', 'defaultListLimit',
  'maxUploadBytes', 'defaultChunkBytes', 'maxChunkBytes', 'eventRingSize', 'eventRingTtlMs',
  'heartbeatMs', 'streamIdleTimeoutMs', 'approvalTtlMs', 'pairingTtlMs',
  'downloadTicketTtlMs', 'uploadIdleTtlMs',
]

export const LIMIT_DEFAULTS = Object.freeze({
  maxJsonBodyBytes: 1_048_576, maxMessageUtf8Bytes: 65_536,
  maxHistoryLimit: 200, defaultHistoryLimit: 50,
  maxSessionListLimit: 200, defaultSessionListLimit: 50,
  maxListLimit: 500, defaultListLimit: 100,
  maxUploadBytes: 2_147_483_648, defaultChunkBytes: 1_048_576, maxChunkBytes: 4_194_304,
  eventRingSize: 1024, eventRingTtlMs: 1_800_000,
  heartbeatMs: 15_000, streamIdleTimeoutMs: 45_000,
  approvalTtlMs: 120_000, pairingTtlMs: 180_000,
  downloadTicketTtlMs: 7_200_000, uploadIdleTtlMs: 86_400_000,
})

function integer(raw, key, def, min, max) {
  const v = raw?.[key]
  if (Number.isSafeInteger(v) && v >= min && v <= max) return v
  return def
}
function bool(raw, key, def) { return typeof raw?.[key] === 'boolean' ? raw[key] : def }
function clampInt(v, def, min, max) {
  if (!Number.isSafeInteger(v)) return def
  return Math.min(max, Math.max(min, v))
}
function truncateChars(s, n) { return [...String(s)].slice(0, n).join('') }

/** Normalize user config and freeze the current health limits snapshot. */
export function normalizeConfig(raw = {}, { defaultDir, hostname = os.hostname() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
  const cfg = {
    version: VERSION,
    dshVersion: DSH_VERSION,
    lanPort: integer(raw, 'lanPort', 18396, 0, 65535),
    controlPort: integer(raw, 'controlPort', 28814, 0, 65535),
    lanHost: typeof raw.lanHost === 'string' ? raw.lanHost : '0.0.0.0',
    hubName: truncateChars((typeof raw.hubName === 'string' && raw.hubName.trim()) || hostname || 'DSH Host', 64),
    workspaceRoots: Array.isArray(raw.workspaceRoots)
      ? raw.workspaceRoots.filter(x => typeof x === 'string' && x)
      : (defaultDir ? [defaultDir] : []),
    discovery: bool(raw, 'discovery', true),
    mdns: bool(raw, 'mdns', true),
    udpDiscovery: bool(raw, 'udpDiscovery', true),
    maxJsonBodyBytes: integer(raw, 'maxJsonBodyBytes', LIMIT_DEFAULTS.maxJsonBodyBytes, 1024, 64 * 1024 * 1024),
    maxMessageUtf8Bytes: integer(raw, 'maxMessageUtf8Bytes', LIMIT_DEFAULTS.maxMessageUtf8Bytes, 1, 1_048_576),
    maxHistoryLimit: 200, defaultHistoryLimit: integer(raw, 'defaultHistoryLimit', 50, 1, 200),
    maxSessionListLimit: 200, defaultSessionListLimit: integer(raw, 'defaultSessionListLimit', 50, 1, 200),
    maxListLimit: 500, defaultListLimit: integer(raw, 'defaultListLimit', 100, 1, 500),
    maxUploadBytes: integer(raw, 'maxUploadBytes', LIMIT_DEFAULTS.maxUploadBytes, 0, 2_147_483_648),
    defaultChunkBytes: integer(raw, 'defaultChunkBytes', LIMIT_DEFAULTS.defaultChunkBytes, 1, 4_194_304),
    maxChunkBytes: integer(raw, 'maxChunkBytes', LIMIT_DEFAULTS.maxChunkBytes, 1, 4_194_304),
    eventRingSize: integer(raw, 'eventRingSize', 1024, 0, 100_000),
    eventRingTtlMs: integer(raw, 'eventRingTtlMs', 1_800_000, 0, 86_400_000),
    heartbeatMs: integer(raw, 'heartbeatMs', 15_000, 100, 3_600_000),
    streamIdleTimeoutMs: integer(raw, 'streamIdleTimeoutMs', 45_000, 1000, 3_600_000),
    approvalTtlMs: clampInt(raw.approvalTtlMs, 120_000, 15_000, 600_000),
    pairingTtlMs: integer(raw, 'pairingTtlMs', 180_000, 1000, 3_600_000),
    downloadTicketTtlMs: integer(raw, 'downloadTicketTtlMs', 7_200_000, 1000, 7 * 86_400_000),
    uploadIdleTtlMs: integer(raw, 'uploadIdleTtlMs', 86_400_000, 1000, 30 * 86_400_000),
    maxStreamsPerDevice: integer(raw, 'maxStreamsPerDevice', 4, 1, 64),
    maxActiveTransfers: integer(raw, 'maxActiveTransfers', 4, 1, 64),
    authFailureLimit: integer(raw, 'authFailureLimit', 20, 1, 1000),
    pairRequestsPerMinute: integer(raw, 'pairRequestsPerMinute', 30, 1, 1000),
    rpcRatePerSecond: Number.isFinite(raw.rpcRatePerSecond) && raw.rpcRatePerSecond > 0 ? raw.rpcRatePerSecond : 20,
    rpcBurst: integer(raw, 'rpcBurst', 40, 1, 1000),
    maxPairingTickets: 3,
    downloadHashMaxBytes: integer(raw, 'downloadHashMaxBytes', 512 * 1024 * 1024, 0, Number.MAX_SAFE_INTEGER),
    dshOrigins: Array.isArray(raw.dshOrigins) ? raw.dshOrigins.filter(o => typeof o === 'string') : [],
  }
  if (cfg.defaultChunkBytes > cfg.maxChunkBytes) cfg.defaultChunkBytes = cfg.maxChunkBytes
  cfg.healthLimits = Object.fromEntries(HEALTH_LIMIT_KEYS.map(k => [k, cfg[k]]))
  Object.defineProperty(cfg, 'publicLimits', { value: cfg.healthLimits, enumerable: false })
  return cfg
}
