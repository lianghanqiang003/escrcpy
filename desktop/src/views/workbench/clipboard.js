export function getClipboardPolicy({ enabled, active, selectedId, deviceIds, lockedIds, broadcast }) {
  const available = deviceIds.filter(id => !lockedIds.includes(id))
  if (!enabled || !active || !available.includes(selectedId))
    return { enabled: false }
  return { enabled: true, sourceId: selectedId, targetIds: broadcast ? available : [selectedId] }
}
