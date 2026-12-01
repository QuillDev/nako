/** Multiple views of a group or chat share one read in flight per id and the last good value. */
export function pollingCache<T>(empty: T, read: (id: string) => Promise<T>, failed: (previous: T, error: Error) => T) {
  const entries = new Map<string, T>()
  const inflight = new Map<string, Promise<void>>()
  const listeners = new Set<() => void>()
  const get = (id: string | null) => id ? entries.get(id) ?? empty : empty
  const emit = () => { for (const listener of listeners) listener() }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function load(id: string): Promise<void> {
    const pending = inflight.get(id)
    if (pending) return pending
    const task = (async () => {
      try {
        entries.set(id, await read(id))
      } catch (error) {
        entries.set(id, failed(get(id), error as Error))
      } finally {
        inflight.delete(id)
        emit()
      }
    })()
    inflight.set(id, task)
    return task
  }
  return { get, subscribe, emit, load }
}

/** Poll only in a visible tab. Some views also refresh immediately on returning to the tab. */
export function pollVisible(read: () => void, every: number, onReturn = true) {
  const visible = () => { if (document.visibilityState === "visible") read() }
  const timer = setInterval(visible, every)
  if (onReturn) document.addEventListener("visibilitychange", visible)
  return () => {
    clearInterval(timer)
    if (onReturn) document.removeEventListener("visibilitychange", visible)
  }
}
