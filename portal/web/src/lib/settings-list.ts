import { subscriptions } from "./subscriptions"
import { useSyncExternalStore } from "react"
import { api, ApiError } from "./api"

/** Load once on first use; a gateway change or a successful edit requests a fresh read. */
export function settingsList<T>(path: string, { hideOn404 = false } = {}) {
  let snapshot: T | false | null = null
  let started = false
  const changes = subscriptions()
  function publish(next: T | false) {
    snapshot = next
    changes.notify()
  }
  function reload() {
    started = true
    return api<T>(path).then(publish, error => {
      publish(hideOn404 && error instanceof ApiError && error.status === 404 ? false : snapshot || false)
    })
  }
  const subscribe = (listener: () => void) => {
    const unsubscribe = changes.subscribe(listener)
    if (!started) void reload()
    return unsubscribe
  }
  const useList = () => useSyncExternalStore(subscribe, () => snapshot)
  return { publish, reload, useList }
}
