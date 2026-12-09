import { useState } from "react"
import { forgetShapes } from "skullet"
import { AuthButton, AuthScreen } from "@/components/portal/auth-screen"
import type { Portal } from "@/hooks/use-portal"
import { api } from "@/lib/api"

export function MovedOrigin({ origin, portal }: { origin: string; portal: Portal }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const host = new URL(origin).host

  async function signOut() {
    setError("")
    setBusy(true)
    try {
      await api("/api/logout", { method: "POST" })
      forgetShapes()
      await portal.boot()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthScreen error={error} note={`This portal moved to ${origin}.`} title="Portal moved">
      <AuthButton onClick={() => location.replace(`${origin}${location.pathname}${location.search}${location.hash}`)}>
        Open {host}
      </AuthButton>
      {portal.me?.signed_in && (
        <AuthButton disabled={busy} onClick={signOut} variant="ghost">
          Sign out
        </AuthButton>
      )}
    </AuthScreen>
  )
}
