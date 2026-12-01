import { subscriptions } from "./subscriptions"
/** One shared import at a time, with failures cleared so a user can retry. */
export function retryableLoader<T>(importer: () => Promise<T>) {
  let value: T | null = null
  let error: unknown = null
  let pending: Promise<T> | null = null
  const changes = subscriptions()
  const load = (): Promise<T> => {
    if (value !== null) return Promise.resolve(value)
    if (pending) return pending
    error = null
    pending = Promise.resolve().then(importer).then(result => {
      value = result
      pending = null
      changes.notify()
      return result
    }, reason => {
      pending = null
      error = reason
      changes.notify()
      throw reason
    })
    changes.notify()
    return pending
  }
  return {
    load,
    get: () => value,
    error: () => error,
    subscribe: changes.subscribe,
  }
}
