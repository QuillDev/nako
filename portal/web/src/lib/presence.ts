import { subscriptions } from "./subscriptions"
// Whether Nako's animated sticker shows what she's doing during a turn. On unless turned off here.
import { useSyncExternalStore } from "react"

const KEY = "presence"
const changes = subscriptions()

const stored = () => localStorage.getItem(KEY) !== "off"

export function setPresence(on: boolean) {
  if (on) localStorage.removeItem(KEY)
  else localStorage.setItem(KEY, "off")
  changes.notify()
}

export const usePresence = () => useSyncExternalStore(changes.subscribe, stored)
