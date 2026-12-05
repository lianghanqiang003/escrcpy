import assert from 'node:assert/strict'
// These protocol checks intentionally run without an Electron or Vitest runtime.
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'
import { DeviceMessageReader, encodeClipboard, encodeKey, encodeText, encodeTouch, VideoPacketReader } from './protocol.js'

function metadata() {
  const data = Buffer.alloc(68)
  data.write('Android phone')
  data.writeUInt32BE(0x68323634, 64)
  return data
}

function size(width, height) {
  const header = Buffer.alloc(12)
  header.writeUInt32BE(0x80000000, 0)
  header.writeUInt32BE(width, 4)
  header.writeUInt32BE(height, 8)
  return header
}

function frame(flags, data) {
  const header = Buffer.alloc(12)
  header.writeBigUInt64BE(flags)
  header.writeUInt32BE(data.length, 8)
  return Buffer.concat([header, data])
}

test('fragmented metadata, session headers and H.264 packets retain boundaries and flags', () => {
  const received = []
  const reader = new VideoPacketReader(packet => received.push(packet))
  const bytes = Buffer.concat([
    metadata(), size(324, 720),
    frame(1n << 62n, Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x80, 0x1E])),
    frame((1n << 61n) | 1234567n, Buffer.from([0, 0, 1, 0x65, 8])),
    size(720, 324), frame(2234567n, Buffer.from([0, 0, 1, 0x41, 9])),
  ])
  for (let i = 0; i < bytes.length; i += 3)
    reader.push(bytes.subarray(i, i + 3))
  assert.equal(received.length, 5)
  assert.deepEqual(received[0], { type: 'size', width: 324, height: 720 })
  assert.equal(received[1].config, true)
  assert.equal(received[2].key, true)
  assert.equal(received[2].timestamp, 1234567)
  assert.deepEqual(received[3], { type: 'size', width: 720, height: 324 })
  assert.equal(received[4].key, false)
  assert.equal(reader.buffer.length, 0)
})

test('malformed media length cannot grow an unbounded receive buffer', () => {
  const header = Buffer.alloc(12)
  header.writeUInt32BE(9 * 1024 * 1024, 8)
  const reader = new VideoPacketReader(() => {})
  assert.throws(() => reader.push(Buffer.concat([metadata(), header])), /length/)
})

test('slow decoding pauses a burst of H.264 frames without dropping reference packets', () => {
  const received = []
  const pending = new Set()
  const reader = new VideoPacketReader((packet) => {
    if (packet.type !== 'frame')
      return
    if (pending.size >= 4)
      return false
    pending.add(packet.timestamp)
    received.push(packet.timestamp)
  })
  const packets = Array.from({ length: 80 }, (_, index) => frame(
    (index === 0 ? 1n << 61n : 0n) | BigInt(index), Buffer.from([0, 0, 1, index === 0 ? 0x65 : 0x41, index]),
  ))
  assert.equal(reader.push(Buffer.concat([metadata(), size(864, 1920), ...packets])), false)
  assert.deepEqual(received, [0, 1, 2, 3])
  while (reader.buffer.length) {
    pending.delete(pending.values().next().value)
    reader.drain()
    assert.ok(pending.size <= 4)
  }
  assert.deepEqual(received, Array.from({ length: 80 }, (_, index) => index))
})

test('paused packet boundaries survive fragmented input and later video size changes', () => {
  const received = []
  let blocked = true
  const reader = new VideoPacketReader((packet) => {
    if (packet.type === 'frame' && blocked)
      return false
    received.push(packet)
  })
  const first = Buffer.concat([metadata(), size(864, 1920), frame(1n << 61n, Buffer.from([1, 2, 3]))])
  reader.push(first.subarray(0, -1))
  assert.equal(reader.push(first.subarray(-1)), false)
  blocked = false
  assert.equal(reader.drain(), true)
  reader.push(size(1920, 864))
  assert.equal(received.length, 3)
  assert.deepEqual([...received[1].data], [1, 2, 3])
  assert.deepEqual(received[2], { type: 'size', width: 1920, height: 864 })
})

test('touch is scaled independently for each phone and releases pressure on up/cancel', () => {
  const a = encodeTouch({ action: 0, x: 0.5, y: 1 }, { width: 324, height: 720 })
  const b = encodeTouch({ action: 1, x: 0.5, y: 1 }, { width: 720, height: 1600 })
  assert.equal(a.length, 32)
  assert.equal(a[0], 2)
  assert.equal(a.readUInt32BE(10), 162)
  assert.equal(a.readUInt32BE(14), 719)
  assert.equal(a.readUInt16BE(22), 65535)
  assert.equal(b.readUInt32BE(10), 360)
  assert.equal(b.readUInt32BE(14), 1599)
  assert.equal(b.readUInt16BE(22), 0)
  assert.equal(b.readUInt32BE(28), 0)
  assert.equal(encodeTouch({ action: 3, x: 0, y: 0 }, { width: 324, height: 720 }).readUInt16BE(22), 0)
})

test('invalid coordinates, actions and unsupported keys are rejected before control injection', () => {
  for (const input of [{ action: 7, x: 0, y: 0 }, { action: 0, x: Number.NaN, y: 0 }, { action: 0, x: -1, y: 0 }])
    assert.throws(() => encodeTouch(input, { width: 324, height: 720 }))
  assert.throws(() => encodeKey(26, 0))
  assert.throws(() => encodeKey(3, 8))
  const key = encodeKey(3, 1)
  assert.equal(key.length, 14)
  assert.equal(key[1], 1)
  assert.equal(key.readUInt32BE(2), 3)
})

test('Unicode text uses UTF-8 clipboard paste framing and preserves complete content', () => {
  const text = '四川消费券🙂\nhttps://u.jd.com/test?a=1&b=2'
  const packet = encodeText(text)
  assert.equal(packet[0], 9)
  assert.equal(packet.readBigUInt64BE(1), 0n)
  assert.equal(packet[9], 1)
  assert.equal(packet.readUInt32BE(10), Buffer.byteLength(text))
  assert.equal(packet.subarray(14).toString('utf8'), text)
  assert.equal(packet.length, Buffer.byteLength(text) + 14)
  for (const invalid of ['', null, '中'.repeat(22000)])
    assert.throws(() => encodeText(invalid))
})

test('fast ASCII typing avoids clipboard replacement while explicit paste remains atomic', () => {
  const direct = encodeText('abc 123!?')
  assert.equal(direct[0], 1)
  assert.equal(direct.readUInt32BE(1), 9)
  assert.equal(direct.subarray(5).toString(), 'abc 123!?')
  assert.equal(encodeText('a'.repeat(301))[0], 9)
  assert.equal(encodeText('ascii pasted', true)[0], 9)
})

test('editing keys preserve modifier state in both down and up packets', () => {
  for (const action of [0, 1]) {
    const selectAll = encodeKey(29, action, 4096)
    assert.equal(selectAll.readUInt32BE(2), 29)
    assert.equal(selectAll.readUInt32BE(10), 4096)
    assert.equal(encodeKey(21, action, 1).readUInt32BE(10), 1)
  }
  assert.throws(() => encodeKey(29, 0, 128))
  assert.throws(() => encodeKey(67, 0, -1))
})

test('device clipboard frames survive UTF-8 fragmentation, ACKs and unrelated UHID packets', () => {
  const text = '双向剪贴板🙂\nhttps://t.vip.com/test?a=1&b=2'
  const bytes = Buffer.from(text)
  const header = Buffer.alloc(5)
  header.writeUInt32BE(bytes.length, 1)
  const ack = Buffer.alloc(9)
  ack[0] = 1
  ack.writeBigUInt64BE(1234567890123456789n, 1)
  const uhid = Buffer.from([2, 0, 1, 0, 3, 10, 11, 12])
  const messages = []
  const reader = new DeviceMessageReader(message => messages.push(message))
  const stream = Buffer.concat([header, bytes, uhid, ack, header, bytes])
  for (const byte of stream) reader.push(Buffer.from([byte]))
  assert.deepEqual(messages, [{ type: 'clipboard', text }, { type: 'clipboard-ack', sequence: 1234567890123456789n }, { type: 'clipboard', text }])
  assert.equal(reader.buffer.length, 0)
})

test('malformed device messages are rejected before allocating their declared body', () => {
  const reader = new DeviceMessageReader(() => assert.fail('Invalid message was delivered'))
  const packet = Buffer.alloc(5)
  packet.writeUInt32BE(1 << 18, 1)
  assert.throws(() => reader.push(packet), /length/)
  assert.equal(reader.buffer.length, 5)
  assert.throws(() => new DeviceMessageReader(() => {}).push(Buffer.from([42])), /Unsupported/)
})

test('clipboard synchronization writes without pasting and keeps 64-bit ACK sequences', () => {
  const text = '只复制，不自动粘贴🙂'
  const sequence = 0xFEDCBA9876543210n
  const packet = encodeClipboard(text, { sequence })
  assert.equal(packet[0], 9)
  assert.equal(packet.readBigUInt64BE(1), sequence)
  assert.equal(packet[9], 0)
  assert.equal(packet.readUInt32BE(10), Buffer.byteLength(text))
  assert.equal(packet.subarray(14).toString(), text)
  assert.equal(encodeClipboard('')[9], 0)
  assert.equal(encodeClipboard('explicit paste', { paste: true })[9], 1)
  assert.throws(() => encodeClipboard('中'.repeat(22000)), /64 KiB/)
  assert.throws(() => encodeClipboard('text', { sequence: -1n }), /sequence/)
  assert.equal(encodeKey(31, 0, 4096).readUInt32BE(2), 31)
})
