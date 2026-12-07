import { useSyncExternalStore } from "react"

/** Minimal pub/sub signal for `useSyncExternalStore`. */
export function createSignal() {
  const listeners = new Set<() => void>()
  return {
    emit() {
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Shared API-backed cache that loads on first subscriber and publishes updates to all consumers. */
export function createCachedResource<T>(
  load: () => Promise<T>,
  onError: (error: unknown, previous: T | false | null) => T | false = (_error, prev) => prev || false,
) {
  let value: T | false | null = null
  let loading: Promise<void> | null = null
  const signal = createSignal()

  function publish(next: T | false) {
    value = next
    signal.emit()
  }

  function reload() {
    loading = load().then(publish, error => publish(onError(error, value)))
    return loading
  }

  function subscribe(listener: () => void) {
    const unsubscribe = signal.subscribe(listener)
    if (!loading) void reload()
    return unsubscribe
  }

  return {
    publish,
    reload,
    use: () => useSyncExternalStore(subscribe, () => value),
  }
}
