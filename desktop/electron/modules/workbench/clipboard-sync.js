const MAX_BYTES = 65536
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\0]/.test(value)
const validText = text => typeof text === 'string' && text.length > 0 && Buffer.byteLength(text, 'utf8') <= MAX_BYTES

// Only text values live in memory. No clipboard payload is logged or persisted.
export function createClipboardSync({ readText, writeText, sendText, onError = () => {}, now = Date.now }) {
  const owners = new Map()
  let baseline
  let sequence = 0n
  let observedVersion
  let ownMacWrites = 0

  function remove(ownerId) {
    owners.delete(ownerId)
    if (!owners.size) {
      baseline = undefined
      observedVersion = undefined
      ownMacWrites = 0
    }
  }

  function set(ownerId, policy = {}) {
    if (!policy.enabled) {
      remove(ownerId)
      return
    }
    if (!validId(policy.sourceId) || !Array.isArray(policy.targetIds) || policy.targetIds.length > 64
      || !policy.targetIds.every(validId) || !policy.targetIds.includes(policy.sourceId)) {
      throw new Error('Invalid clipboard targets')
    }
    const targetIds = [...new Set(policy.targetIds)]
    const previous = owners.get(ownerId)
    // Enabling or changing the primary never overwrites either existing clipboard.
    if (!owners.size)
      baseline = readText()
    const state = previous || { pending: new Map(), writes: new Map() }
    if (state.sourceId !== policy.sourceId)
      state.lastIncoming = null
    state.sourceId = policy.sourceId
    state.targetIds = targetIds
    for (const map of [state.pending, state.writes]) {
      for (const deviceId of map.keys()) {
        if (!targetIds.includes(deviceId))
          map.delete(deviceId)
      }
    }
    owners.set(ownerId, state)
  }

  function deliver(ownerId, state, deviceId, text) {
    sequence = sequence === 0xFFFFFFFFFFFFFFFFn ? 1n : sequence + 1n
    const writes = state.writes.get(deviceId) || new Map()
    writes.set(sequence, { text, at: now() })
    while (writes.size > 8)
      writes.delete(writes.keys().next().value)
    state.writes.set(deviceId, writes)
    try {
      if (sendText(ownerId, deviceId, text, sequence)) {
        state.pending.delete(deviceId)
        return
      }
    }
    catch {
      onError(ownerId)
    }
    writes.delete(sequence)
    // A reconnect gets only the newest value, never a replay of typing/paste.
    state.pending.set(deviceId, text)
  }

  function poll(version) {
    if (!owners.size)
      return
    let text
    try {
      text = readText()
    }
    catch {
      for (const ownerId of owners.keys()) onError(ownerId)
      return
    }
    const hasVersion = Number.isSafeInteger(version)
    const previousVersion = observedVersion
    const versionChanged = hasVersion && previousVersion !== undefined && version !== previousVersion
    if (hasVersion)
      observedVersion = version
    // A native pasteboard write can advance its counter more than once.
    const ownEcho = versionChanged && text === baseline && ownMacWrites > 0
    if (hasVersion && (versionChanged || previousVersion === undefined))
      ownMacWrites = 0
    if (ownEcho || (text === baseline && !versionChanged))
      return
    baseline = text
    // Copying an image/file or clearing one side must not erase the other side.
    if (!validText(text))
      return
    for (const [ownerId, state] of owners) {
      for (const deviceId of state.targetIds) deliver(ownerId, state, deviceId, text)
    }
  }

  function receive(ownerId, deviceId, text) {
    const state = owners.get(ownerId)
    if (!state || state.sourceId !== deviceId || !validText(text))
      return false
    // Some Android builds notify twice for one copy. A late duplicate must not
    // overwrite a newer desktop copy made between the two notifications.
    if (state.lastIncoming?.text === text && now() - state.lastIncoming.at < 300)
      return false
    const writes = state.writes.get(deviceId)
    if (writes) {
      for (const [id, write] of writes) {
        if (now() - write.at > 2000)
          writes.delete(id)
        else if (write.text === text)
          return false
      }
    }
    try {
      if (readText() !== text) {
        writeText(text)
        if (observedVersion !== undefined)
          ownMacWrites++
      }
      baseline = text
      state.lastIncoming = { text, at: now() }
    }
    catch {
      onError(ownerId)
      return false
    }
    for (const target of state.targetIds) {
      if (target !== deviceId)
        deliver(ownerId, state, target, text)
    }
    return true
  }

  function acknowledge(ownerId, deviceId, id) {
    owners.get(ownerId)?.writes.get(deviceId)?.delete(id)
  }

  function forget(ownerId, deviceId) {
    owners.get(ownerId)?.writes.delete(deviceId)
  }

  function connected(ownerId, deviceId) {
    const state = owners.get(ownerId)
    const text = state?.pending.get(deviceId)
    if (text && state.targetIds.includes(deviceId))
      deliver(ownerId, state, deviceId, text)
  }

  function close() {
    owners.clear()
    baseline = undefined
    observedVersion = undefined
    ownMacWrites = 0
  }

  function resetVersion() {
    observedVersion = undefined
    ownMacWrites = 0
  }

  return { set, remove, poll, receive, acknowledge, forget, connected, close, resetVersion, enabled: () => owners.size > 0 }
}
