import dgram from 'node:dgram'
import os from 'node:os'
import {
  parseQuestions, buildDnsResponse, buildRecords, servicePointerRecord,
} from './mdns-dns.js'

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const TYPE_NAME = '_dsh-remote._tcp.local'

export function lanAddresses() {
  const out = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue
      if (item.address.startsWith('127.') || item.address.startsWith('169.254.') || item.address === '0.0.0.0') continue
      if (!out.includes(item.address)) out.push(item.address)
    }
  }
  return out
}

export function truncateUtf8Bytes(s, max) {
  let out = '', n = 0
  for (const ch of String(s)) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (n + b > max) break
    out += ch; n += b
  }
  return out
}

/**
 * Optional discovery surfaces: raw mDNS (`_dsh-remote._tcp`) and UDP 18396
 * broadcast fallback. Both are metadata-only and perform no authentication.
 */
export class Discovery {
  constructor({ config, store, port, now = Date.now, log = () => {} }) {
    this.config = config
    this.store = store
    this.port = port
    this.now = now
    this.log = log
    this.udp = null
    this.mdns = null
    this.timers = []
    this.rates = new Map()
    this.records = []
  }

  _limited(key, max, windowMs) {
    const now = this.now()
    const arr = (this.rates.get(key) ?? []).filter(t => now - t < windowMs)
    if (arr.length >= max) { this.rates.set(key, arr); return true }
    arr.push(now); this.rates.set(key, arr)
    return false
  }

  async start() {
    if (!this.config.discovery) return
    if (this.config.udpDiscovery) await this._startUdp()
    if (this.config.mdns) await this._startMdns()
  }

  async _startUdp() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.udp = sock
    sock.on('message', (msg, rinfo) => {
      if (msg.length > 512) return
      if (this._limited(`udp:${rinfo.address}`, 5, 1000)) return
      let obj
      try { obj = JSON.parse(msg.toString('utf8')) } catch { return }
      if (!obj || obj.v !== 1 || obj.t !== 'dsh.discover') return
      if (typeof obj.nonce !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(obj.nonce)) return
      const hub = this.store.data.hub
      const reply = Buffer.from(JSON.stringify({
        v: 1, t: 'dsh.announce', deviceId: hub.deviceId, name: hub.name,
        version: this.config.version, port: this.port, nonce: obj.nonce,
      }), 'utf8')
      if (reply.length > 1024) return
      try { sock.send(reply, rinfo.port, rinfo.address) } catch {}
    })
    sock.on('error', e => this.log('udp_discovery_error', { code: e.code ?? 'error' }))
    await new Promise(resolve => {
      const onErr = () => resolve()
      sock.once('error', onErr)
      sock.bind(this.port, '0.0.0.0', () => { sock.off('error', onErr); resolve() })
    })
  }

  _mdnsRecords(ttl) {
    const hub = this.store.data.hub
    const prefix = String(hub.deviceId).replace(/-/g, '').slice(0, 8)
    const label = truncateUtf8Bytes(hub.name.replace(/[.\u0000-\u001f]/g, ' ').trim() || 'dsh-host', 63)
    const instanceName = `${label}.${TYPE_NAME}`
    const hostName = `${prefix}.local`
    const txt = { deviceId: hub.deviceId, name: truncateUtf8Bytes(hub.name, 63), version: this.config.version }
    const addresses = lanAddresses()
    const records = buildRecords({ typeName: TYPE_NAME, instanceName, hostName, port: this.port, txt, addresses, ttl })
    return { records, instanceName, hostName, serviceRecord: servicePointerRecord('_services._dns-sd._udp.local', TYPE_NAME, ttl) }
  }

  async _startMdns() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.mdns = sock
    sock.on('error', e => this.log('mdns_error', { code: e.code ?? 'error' }))
    await new Promise(resolve => {
      const onErr = () => resolve()
      sock.once('error', onErr)
      sock.bind(MDNS_PORT, () => {
        sock.off('error', onErr)
        try { sock.addMembership(MDNS_ADDR) } catch {}
        try { sock.setMulticastTTL(255) } catch {}
        try { sock.setMulticastLoopback(true) } catch {}
        resolve()
      })
    })
    if (!this.mdns) return
    sock.on('message', (msg, rinfo) => this._onMdnsMessage(msg, rinfo))
    this._announce(120)
    const t1 = setTimeout(() => { if (this.mdns) this._announce(120) }, 1000); t1.unref?.()
    const refresh = setInterval(() => { if (this.mdns) this._announce(120) }, 60_000); refresh.unref?.()
    this.timers.push(t1, refresh)
  }

  _announce(ttl) {
    if (!this.mdns) return
    try {
      const { records } = this._mdnsRecords(ttl)
      const packet = buildDnsResponse(0, records)
      this.mdns.send(packet, MDNS_PORT, MDNS_ADDR)
    } catch (e) { this.log('mdns_announce_error', { code: e.code ?? 'error' }) }
  }

  _onMdnsMessage(msg, rinfo) {
    try {
      const parsed = parseQuestions(msg)
      if ((parsed.flags & 0x8000) !== 0) return // response, including our own announcements
      const { records, instanceName, hostName, serviceRecord } = this._mdnsRecords(120)
      const out = []
      for (const q of parsed.questions) {
        const name = q.name.replace(/\.$/, '').toLowerCase()
        const any = q.type === 255
        if (name === TYPE_NAME && (q.type === 12 || any)) out.push(...records)
        else if (name === '_services._dns-sd._udp.local' && (q.type === 12 || any)) out.push(serviceRecord)
        else if (name === instanceName.toLowerCase() && (q.type === 33 || q.type === 16 || any)) out.push(...records.filter(r => r.name === instanceName))
        else if (name === hostName.toLowerCase() && (q.type === 1 || any)) out.push(...records.filter(r => r.name === hostName))
      }
      if (out.length === 0) return
      if (this._limited(`mdns:${rinfo.address}`, 5, 1000)) return
      const legacy = parsed.id !== 0 || rinfo.port !== MDNS_PORT
      const packet = buildDnsResponse(legacy ? parsed.id : 0, out)
      if (legacy) this.mdns.send(packet, rinfo.port, rinfo.address)
      else this.mdns.send(packet, MDNS_PORT, MDNS_ADDR)
    } catch {}
  }

  stop() {
    for (const t of this.timers) { clearTimeout(t); clearInterval(t) }
    this.timers = []
    if (this.mdns) {
      try {
        const { records } = this._mdnsRecords(0)
        this.mdns.send(buildDnsResponse(0, records), MDNS_PORT, MDNS_ADDR)
      } catch {}
      try { this.mdns.close() } catch {}
      this.mdns = null
    }
    if (this.udp) { try { this.udp.close() } catch {}; this.udp = null }
  }
}
