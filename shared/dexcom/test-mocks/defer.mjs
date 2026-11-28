/** Timers run SCALE times faster than asked. */
export const SCALE = 50

export function later(ms, fn) {
  return { id: setTimeout(fn, Math.max(0, ms / SCALE)) }
}

export function cancelLater(handle) {
  if (handle) clearTimeout(handle.id)
}
