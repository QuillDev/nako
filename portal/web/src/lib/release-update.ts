import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { api, ApiError } from "./api"

/** The Nako release this machine runs, the newest on its channel, and whether an update is running. */
export type ReleaseState = {
  installed: string
  latest: string | null
  available: boolean
  updating: boolean
  error: string | null
  /** Commit titles from the installed release up to the newest, newest first; null when unknown. */
  changes?: string[] | null
}

const CHECK_EVERY = 60_000
const WHILE_UPDATING = 3_000
const SHOW_RESULT = 3_000

/** Where a check the owner asked for stands, while it runs and briefly after. */
export type CheckState = "checking" | "latest" | "error"

/** The update this page started or saw running. Kept outside React so the Updating screen outlives the sidebar while Nako restarts. */
type Running = { from: string; to: string | null }
let running: Running | null = null
const listeners = new Set<() => void>()
function setRunning(next: Running | null) {
  running = next
  for (const listener of listeners) listener()
}

function noteRelease(release: ReleaseState) {
  if (release.updating && !running) setRunning({ from: release.installed, to: release.latest })
  return release
}

/**
 * The update under way, if any. While it runs, the portal itself restarts and its requests fail;
 * once it answers again on a new release the page reloads onto it. A failed update ends the wait
 * and the version menu shows why.
 */
export function useRunningUpdate() {
  const update = useSyncExternalStore(
    changed => {
      listeners.add(changed)
      return () => listeners.delete(changed)
    },
    () => running,
    () => null,
  )
  useEffect(() => {
    if (!update) return
    const timer = setInterval(async () => {
      try {
        const release = await api<ReleaseState>("/api/release")
        if (release.updating) return
        if (release.installed !== update.from) location.reload()
        else setRunning(null)
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) setRunning(null)
      }
    }, WHILE_UPDATING)
    return () => clearInterval(timer)
  }, [update])
  return update
}

/** Null where the portal doesn't run from an installed release (a checkout, a demo). */
export function useReleaseUpdate() {
  const [state, setState] = useState<ReleaseState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [checked, setChecked] = useState<CheckState | null>(null)
  const clear = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(clear.current), [])
  const updating = Boolean(state?.updating)
  useEffect(() => {
    const controller = new AbortController()
    function read() {
      return api<ReleaseState>("/api/release", { signal: controller.signal })
        .then(release => {
          if (controller.signal.aborted) return
          return setState(noteRelease(release))
        })
        .catch(e => { if (!controller.signal.aborted && e instanceof ApiError && e.status === 404) setState(null) })
    }
    void read()
    const timer = setInterval(() => void read(), updating ? WHILE_UPDATING : CHECK_EVERY)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [updating])
  const update = useCallback(async () => {
    setError(null)
    try {
      setState(noteRelease(await api<ReleaseState>("/api/release/update", { method: "POST" })))
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])
  const check = useCallback(async () => {
    clearTimeout(clear.current)
    setChecked("checking")
    let result: CheckState | null = "error"
    try {
      const release = noteRelease(await api<ReleaseState>("/api/release?check=1"))
      setState(release)
      result = release.available ? null : "latest"
    } catch {}
    setChecked(result)
    clear.current = setTimeout(() => setChecked(null), SHOW_RESULT)
  }, [])
  return state ? { ...state, error: error ?? state.error, update, check, checked } : null
}
