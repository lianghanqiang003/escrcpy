import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'
import { createClipboardSync } from './clipboard-sync.js'

function fixture() {
  const state = { text: 'existing computer clipboard', readCount: 0, writes: [], sent: [], errors: [], ready: true, time: 0, failRead: false, failWrite: false, failSend: false }
  const sync = createClipboardSync({
    readText() {
      state.readCount++
      if (state.failRead)
        throw new Error('Clipboard unavailable')
      return state.text
    },
    writeText(text) {
      if (state.failWrite)
        throw new Error('Clipboard unavailable')
      state.writes.push(text)
      state.text = text
    },
    sendText(ownerId, deviceId, text, sequence) {
      if (state.failSend)
        throw new Error('Disconnected')
      if (!state.ready)
        return false
      state.sent.push({ ownerId, deviceId, text, sequence })
      return true
    },
    onError: id => state.errors.push(id),
    now: () => state.time,
  })
  const enable = (sourceId = 'a', targetIds = ['a', 'b']) => sync.set(1, { enabled: true, sourceId, targetIds })
  return { state, sync, enable }
}

test('enabling preserves existing clipboards; computer copies follow configured targets once', () => {
  const f = fixture()
  f.sync.poll()
  assert.equal(f.state.readCount, 0)
  f.enable()
  f.sync.poll()
  assert.deepEqual(f.state.sent, [])
  assert.deepEqual(f.state.writes, [])
  f.state.text = '电脑复制🙂\nhttps://t.vip.com/sample?a=1&b=2'
  f.sync.poll()
  f.sync.poll()
  assert.deepEqual(f.state.sent.map(x => [x.deviceId, x.text]), [['a', f.state.text], ['b', f.state.text]])
  assert.equal(f.state.sent[0].sequence, 1n)
})

test('only primary phone copies reach the computer and group; the next poll does not echo', () => {
  const f = fixture()
  f.enable()
  assert.equal(f.sync.receive(1, 'b', 'secondary private clipboard'), false)
  assert.equal(f.sync.receive(99, 'a', 'other window'), false)
  assert.deepEqual(f.state.writes, [])
  const text = '手机复制中文🙂\n商品链接'
  assert.equal(f.sync.receive(1, 'a', text), true)
  f.sync.poll()
  assert.deepEqual(f.state.writes, [text])
  assert.deepEqual(f.state.sent.map(x => [x.deviceId, x.text]), [['b', text]])
})

test('primary changes, removed targets and disabling reject stale phone events', () => {
  const f = fixture()
  f.enable()
  f.enable('b', ['b'])
  assert.equal(f.sync.receive(1, 'a', 'old primary'), false)
  assert.equal(f.sync.receive(1, 'b', 'new primary'), true)
  assert.equal(f.state.text, 'new primary')
  assert.deepEqual(f.state.sent, [])
  f.sync.set(1, { enabled: false })
  const reads = f.state.readCount
  f.state.text = 'copied while disabled'
  f.sync.poll()
  assert.equal(f.sync.receive(1, 'b', 'late notification'), false)
  assert.equal(f.state.readCount, reads)
  assert.equal(f.state.text, 'copied while disabled')
})

test('delayed setter echoes cannot roll back newer computer text; ACK permits a new real copy', () => {
  const f = fixture()
  f.enable('a', ['a'])
  f.state.text = 'first'
  f.sync.poll()
  f.state.text = 'second'
  f.sync.poll()
  assert.equal(f.sync.receive(1, 'a', 'first'), false)
  assert.equal(f.state.text, 'second')
  f.sync.acknowledge(1, 'a', f.state.sent[0].sequence)
  assert.equal(f.sync.receive(1, 'a', 'first'), true)
  assert.equal(f.state.text, 'first')
  f.sync.poll()
  assert.equal(f.state.sent.length, 2)
})

test('reconnection sends only the latest pending clipboard and forgets old session echoes', () => {
  const f = fixture()
  f.enable('a', ['a'])
  f.state.ready = false
  for (const text of ['old copy', 'latest copy']) {
    f.state.text = text
    f.sync.poll()
  }
  f.sync.forget(1, 'a')
  f.state.ready = true
  f.sync.connected(1, 'a')
  f.sync.connected(1, 'a')
  assert.deepEqual(f.state.sent.map(x => x.text), ['latest copy'])
  f.sync.forget(1, 'a')
  assert.equal(f.sync.receive(1, 'a', 'latest copy'), true)
})

test('removing a group target discards its pending copy before it reconnects', () => {
  const f = fixture()
  f.enable()
  f.state.ready = false
  f.state.text = 'while offline'
  f.sync.poll()
  f.enable('a', ['a'])
  f.state.ready = true
  f.sync.connected(1, 'b')
  f.sync.connected(1, 'a')
  assert.deepEqual(f.state.sent.map(x => x.deviceId), ['a'])
  f.sync.close()
  assert.equal(f.sync.receive(1, 'a', 'closed'), false)
})

test('non-text, empty and oversized clipboard values never erase the other side', () => {
  const f = fixture()
  f.enable()
  for (const text of ['', null, '中'.repeat(22000)]) {
    f.state.text = text
    f.sync.poll()
    assert.equal(f.sync.receive(1, 'a', text), false)
  }
  assert.deepEqual(f.state.sent, [])
  assert.deepEqual(f.state.writes, [])
  assert.throws(() => f.enable('not present', ['a']), /targets/)
  assert.throws(() => f.enable('bad id', ['bad id']), /targets/)
})

test('failed setters are bounded, emit no text, and do not discard the latest pending copy', () => {
  const f = fixture()
  f.enable('a', ['a'])
  f.state.failSend = true
  f.state.text = 'pending'
  f.sync.poll()
  f.sync.poll()
  assert.deepEqual(f.state.errors, [1])
  f.state.failSend = false
  f.sync.connected(1, 'a')
  assert.deepEqual(f.state.sent.map(x => x.text), ['pending'])
  f.state.failWrite = true
  assert.equal(f.sync.receive(1, 'a', 'new phone copy'), false)
  assert.equal(f.state.text, 'pending')
  f.state.failRead = true
  f.sync.poll()
  assert.deepEqual(f.state.errors, [1, 1, 1])
  f.sync.remove(1)
  f.sync.connected(1, 'a')
  assert.equal(f.state.sent.length, 1)
})

test('Mac change counters detect copying identical text again without reflecting our own write', () => {
  const f = fixture()
  f.enable('a', ['a'])
  f.sync.poll(10)
  assert.deepEqual(f.state.sent, [])
  f.sync.poll(11)
  assert.equal(f.state.sent.length, 1, 'a real copy of the same existing text still reaches the phone')
  const text = 'phone text'
  f.sync.receive(1, 'a', text)
  f.sync.poll(12)
  assert.equal(f.state.sent.length, 1, 'our own pasteboard write must not bounce back')
  f.sync.poll(13)
  assert.equal(f.state.sent.length, 2, 'copying that same phone text on the Mac is a new user copy')
  f.sync.resetVersion()
  f.sync.poll(100)
  assert.equal(f.state.sent.length, 2, 'restarting the watcher seeds its counter without overwriting a clipboard')
})

test('duplicate Android notifications cannot overwrite a newer desktop copy', () => {
  const f = fixture()
  f.enable('a', ['a'])
  f.sync.receive(1, 'a', 'phone copy')
  f.state.text = 'new desktop copy'
  f.state.time = 25
  assert.equal(f.sync.receive(1, 'a', 'phone copy'), false)
  assert.equal(f.state.text, 'new desktop copy')
  f.sync.poll()
  assert.deepEqual(f.state.sent.map(x => x.text), ['new desktop copy'])
  f.state.time = 1000
  assert.equal(f.sync.receive(1, 'a', 'phone copy'), true, 'a later real copy still works')
  assert.equal(f.state.text, 'phone copy')
})
