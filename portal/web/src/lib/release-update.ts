import { useCallback, useEffect, useState } from "react"
import { api, ApiError } from "./api"

/** The Nako release this machine runs, the newest on its channel, and whether an update is running. */
export type ReleaseState = {
  installed: string
  latest: string | null
  available: boolean
  updating: boolean
  error: string | null
}

const CHECK_EVERY = 60_000
const WHILE_UPDATING = 3_000

/** Null where the portal doesn't run from an installed release (a checkout, a demo). */
export function useReleaseUpdate() {
  const [state, setState] = useState<ReleaseState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const updating = Boolean(state?.updating)
  useEffect(() => {
    const controller = new AbortController()
    function read() {
      return api<ReleaseState>("/api/release", { signal: controller.signal })
        .then(release => {
          if (controller.signal.aborted) return
          return setState(release)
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
      setState(await api<ReleaseState>("/api/release/update", { method: "POST" }))
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])
  return state ? { ...state, error: error ?? state.error, update } : null
}
