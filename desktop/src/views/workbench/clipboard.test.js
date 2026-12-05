import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'
import { getClipboardPolicy } from './clipboard.js'

test('clipboard uses the selected primary and follows group targets without unlocking script phones', () => {
  const options = { enabled: true, active: true, selectedId: 'a', deviceIds: ['a', 'b', 'c'], lockedIds: ['c'], broadcast: false }
  assert.deepEqual(getClipboardPolicy(options), { enabled: true, sourceId: 'a', targetIds: ['a'] })
  assert.deepEqual(getClipboardPolicy({ ...options, broadcast: true }), { enabled: true, sourceId: 'a', targetIds: ['a', 'b'] })
  assert.deepEqual(getClipboardPolicy({ ...options, selectedId: 'b' }), { enabled: true, sourceId: 'b', targetIds: ['b'] })
  for (const changes of [{ enabled: false }, { active: false }, { selectedId: 'gone' }, { selectedId: 'c' }])
    assert.deepEqual(getClipboardPolicy({ ...options, ...changes }), { enabled: false })
})
