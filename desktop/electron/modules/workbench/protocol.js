// scrcpy 4.x: a codec id, then 12-byte session/media headers.
// https://github.com/Genymobile/scrcpy/blob/master/doc/develop.md
export class VideoPacketReader {
  buffer = Buffer.alloc(0)
  metadataRead = false

  constructor(onPacket) {
    this.onPacket = onPacket
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    return this.drain()
  }

  // false means the consumer is full: keep the complete packet for the next ACK.
  drain() {
    if (!this.metadataRead) {
      if (this.buffer.length < 68)
        return true
      if (this.buffer.readUInt32BE(64) !== 0x68323634)
        throw new Error('Expected an H.264 scrcpy stream')
      this.metadataRead = true
      this.buffer = this.buffer.subarray(68)
    }
    while (this.buffer.length >= 12) {
      const flags = this.buffer.readBigUInt64BE(0)
      if (flags & (1n << 63n)) {
        if (this.onPacket({ type: 'size', width: this.buffer.readUInt32BE(4), height: this.buffer.readUInt32BE(8) }) === false)
          return false
        this.buffer = this.buffer.subarray(12)
        continue
      }
      const length = this.buffer.readUInt32BE(8)
      if (length > 8 * 1024 * 1024)
        throw new Error('Invalid scrcpy packet length')
      if (this.buffer.length < length + 12)
        return true
      const accepted = this.onPacket({
        type: 'frame',
        config: !!(flags & (1n << 62n)),
        key: !!(flags & (1n << 61n)),
        timestamp: Number(flags & ((1n << 61n) - 1n)),
        data: this.buffer.subarray(12, 12 + length),
      })
      if (accepted === false)
        return false
      this.buffer = this.buffer.subarray(12 + length)
    }
    return true
  }
}

// The control socket carries device messages, independently of video framing.
// scrcpy 4.1 DeviceMessageWriter: clipboard, clipboard ACK and UHID output.
export class DeviceMessageReader {
  buffer = Buffer.alloc(0)

  constructor(onMessage) {
    this.onMessage = onMessage
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length) {
      const type = this.buffer[0]
      let length
      let message
      if (type === 0) {
        if (this.buffer.length < 5)
          return
        const size = this.buffer.readUInt32BE(1)
        if (size > (1 << 18) - 5)
          throw new Error('Invalid clipboard message length')
        length = 5 + size
        if (this.buffer.length < length)
          return
        message = { type: 'clipboard', text: this.buffer.subarray(5, length).toString('utf8') }
      }
      else if (type === 1) {
        length = 9
        if (this.buffer.length < length)
          return
        message = { type: 'clipboard-ack', sequence: this.buffer.readBigUInt64BE(1) }
      }
      else if (type === 2) {
        if (this.buffer.length < 5)
          return
        length = 5 + this.buffer.readUInt16BE(3)
        if (this.buffer.length < length)
          return
        // Workbench does not use UHID, but must consume it without losing framing.
      }
      else {
        throw new Error('Unsupported device control message')
      }
      this.buffer = this.buffer.subarray(length)
      if (message)
        this.onMessage(message)
    }
  }
}

export function encodeClipboard(text, { paste = false, sequence = 0n } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 65536)
    throw new Error('Clipboard text exceeds the 64 KiB limit')
  if (typeof sequence !== 'bigint' || sequence < 0n || sequence > 0xFFFFFFFFFFFFFFFFn)
    throw new Error('Invalid clipboard sequence')
  const bytes = Buffer.from(text, 'utf8')
  const packet = Buffer.alloc(14 + bytes.length)
  packet[0] = 9
  packet.writeBigUInt64BE(sequence, 1)
  packet[9] = paste ? 1 : 0
  packet.writeUInt32BE(bytes.length, 10)
  bytes.copy(packet, 14)
  return packet
}

export function encodeTouch(input, size) {
  if (![0, 1, 2, 3].includes(input.action))
    throw new Error('Invalid touch action')
  const { width, height } = size
  if (!(width > 0 && height > 0 && width <= 65535 && height <= 65535))
    throw new Error('Video is not ready')
  const x = Number(input.x)
  const y = Number(input.y)
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1)
    throw new Error('Invalid touch coordinates')
  const up = input.action === 1 || input.action === 3
  const packet = Buffer.alloc(32)
  packet[0] = 2
  packet[1] = input.action
  packet.writeBigUInt64BE(0n, 2)
  packet.writeUInt32BE(Math.min(width - 1, Math.round(x * width)), 10)
  packet.writeUInt32BE(Math.min(height - 1, Math.round(y * height)), 14)
  packet.writeUInt16BE(width, 18)
  packet.writeUInt16BE(height, 20)
  packet.writeUInt16BE(up ? 0 : 65535, 22)
  packet.writeUInt32BE(0, 24)
  packet.writeUInt32BE(up ? 0 : 1, 28)
  return packet
}

export function encodeKey(keyCode, action, metaState = 0) {
  if (![3, 4, 19, 20, 21, 22, 24, 25, 29, 31, 61, 66, 67, 92, 93, 111, 112, 122, 123, 187, 224].includes(keyCode) || ![0, 1].includes(action)
    || ![0, 1, 4096, 4097].includes(metaState)) {
    throw new Error('Unsupported control key')
  }
  const packet = Buffer.alloc(14)
  packet[0] = 0
  packet[1] = action
  packet.writeUInt32BE(keyCode, 2)
  packet.writeUInt32BE(metaState, 10)
  return packet
}

export function encodeText(text, paste = false) {
  if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > 65536)
    throw new Error('Text must contain 1 to 65536 UTF-8 bytes')
  const bytes = Buffer.from(text, 'utf8')
  // Printable ASCII uses direct key injection, so fast typing never races
  // successive clipboard replacements. IME commits/paste use UTF-8 clipboard.
  const direct = !paste && /^[\x20-\x7E]{1,300}$/.test(text)
  if (!direct)
    return encodeClipboard(text, { paste: true })
  const packet = Buffer.alloc(5 + bytes.length)
  packet[0] = 1
  packet.writeUInt32BE(bytes.length, 1)
  bytes.copy(packet, 5)
  return packet
}
