import { useState } from "react"
import { forgetShapes } from "skullet"
import { AuthButton, AuthScreen } from "@/components/portal/auth-screen"
import type { Portal } from "@/hooks/use-portal"
import { api } from "@/lib/api"

const isAndroid = () => /NakoAndroid\//.test(navigator.userAgent)

export function MovedOrigin({ origin, portal }: { origin: string; portal: Portal }) {
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState("")
  const android = isAndroid()
  const host = new URL(origin).host

  async function copyAddress() {
    setError("")
    try {
      await navigator.clipboard.writeText(origin)
      setCopied(true)
    } catch {
      setError(`Enter ${origin} in Change server.`)
    }
  }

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

  const note = android && copied ? `Copied ${origin}.` : `This portal moved to ${origin}.`

  return (
    <AuthScreen error={error} note={note} title="Portal moved">
      {android ? (
        <AuthButton disabled={busy} onClick={copyAddress}>
          {copied ? "Copied address" : `Copy ${host}`}
        </AuthButton>
      ) : (
        <AuthButton onClick={() => location.replace(`${origin}${location.pathname}${location.search}${location.hash}`)}>
          Open {host}
        </AuthButton>
      )}
      {portal.me?.signed_in && (
        <AuthButton disabled={busy} onClick={signOut} variant="ghost">
          Sign out
        </AuthButton>
      )}
    </AuthScreen>
  )
}
