/** Notify React subscribers after a shared value changes. Each store owns its own set. */
export function subscriptions() {
  const listeners = new Set<() => void>()
  function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const notify = () => { for (const listener of listeners) listener() }
  return { subscribe, notify }
}
