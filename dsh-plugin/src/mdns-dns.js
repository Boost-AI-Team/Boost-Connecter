/** Minimal DNS wire helpers for the mDNS responder (no external dependencies). */

export function encodeName(name) {
  const clean = String(name).replace(/\.$/, '')
  const labels = clean ? clean.split('.') : []
  const parts = []
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf8')
    if (buf.length === 0 || buf.length > 63) throw new Error('invalid DNS label')
    parts.push(Buffer.from([buf.length]), buf)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

export function decodeName(msg, offset) {
  const labels = []
  let pos = offset
  let end = offset
  let jumped = false
  for (let guard = 0; guard < 128; guard++) {
    if (pos >= msg.length) throw new Error('truncated name')
    const len = msg[pos]
    if (len === 0) {
      pos += 1
      if (!jumped) end = pos
      return { name: labels.join('.'), next: end }
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= msg.length) throw new Error('truncated pointer')
      const ptr = ((len & 0x3f) << 8) | msg[pos + 1]
      if (!jumped) end = pos + 2
      jumped = true
      pos = ptr
      continue
    }
    if (len > 63 || pos + 1 + len > msg.length) throw new Error('invalid label')
    labels.push(msg.subarray(pos + 1, pos + 1 + len).toString('utf8'))
    pos += 1 + len
    if (!jumped) end = pos
  }
  throw new Error('name pointer loop')
}

export function parseQuestions(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 12) throw new Error('short DNS packet')
  const qd = msg.readUInt16BE(4)
  const questions = []
  let pos = 12
  for (let i = 0; i < qd; i++) {
    const { name, next } = decodeName(msg, pos)
    if (next + 4 > msg.length) throw new Error('truncated question')
    questions.push({ name, type: msg.readUInt16BE(next), cls: msg.readUInt16BE(next + 2) })
    pos = next + 4
  }
  return {
    id: msg.readUInt16BE(0), flags: msg.readUInt16BE(2), qd, an: msg.readUInt16BE(6),
    questions,
  }
}

function rr(name, type, cls, ttl, rdata) {
  const header = Buffer.alloc(10)
  header.writeUInt16BE(type, 0)
  header.writeUInt16BE(cls, 2)
  header.writeUInt32BE(ttl >>> 0, 4)
  header.writeUInt16BE(rdata.length, 8)
  return Buffer.concat([encodeName(name), header, rdata])
}

export function txtRdata(entries) {
  const parts = []
  for (const [k, v] of Object.entries(entries)) {
    let s = `${k}=${v}`
    let buf = Buffer.from(s, 'utf8')
    while (buf.length > 255) {
      let cut = 255
      while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--
      parts.push(Buffer.from([cut]), buf.subarray(0, cut))
      buf = buf.subarray(cut)
    }
    parts.push(Buffer.from([buf.length]), buf)
  }
  return Buffer.concat(parts)
}

export function buildDnsResponse(id, records, { authoritative = true } = {}) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  header.writeUInt16BE(authoritative ? 0x8400 : 0x8000, 2)
  header.writeUInt16BE(0, 4)
  header.writeUInt16BE(records.length, 6)
  return Buffer.concat([header, ...records])
}

export function buildRecords({ typeName, instanceName, hostName, port, txt, addresses, ttl }) {
  const cls = 0x8001
  const records = []
  records.push(rr(typeName, 12, 1, ttl, encodeName(instanceName)))
  const srvHead = Buffer.alloc(6)
  srvHead.writeUInt16BE(0, 0); srvHead.writeUInt16BE(0, 2); srvHead.writeUInt16BE(port, 4)
  records.push(rr(instanceName, 33, cls, ttl, Buffer.concat([srvHead, encodeName(hostName)])))
  const txtData = txtRdata(txt)
  records.push(rr(instanceName, 16, cls, ttl, txtData))
  for (const address of addresses) {
    const octets = address.split('.').map(Number)
    records.push(rr(hostName, 1, cls, ttl, Buffer.from(octets)))
  }
  return records
}

export function servicePointerRecord(serviceType, instanceName, ttl) {
  return rr(serviceType, 12, 1, ttl, encodeName(instanceName))
}
