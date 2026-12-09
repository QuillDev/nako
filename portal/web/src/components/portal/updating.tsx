import { LoaderCircleIcon } from "lucide-react"
import { useRunningUpdate } from "@/lib/release-update"
import { AuthScreen } from "./auth-screen"

/** Covers the portal while Nako installs an update, so a restart never looks like a crash. */
export function UpdatingScreen() {
  const release = useRunningUpdate()
  if (!release) return null
  const note = `Installing ${release.to ?? "the update"}. Nako comes back when it's done.`
  return (
    <div aria-live="polite" className="fixed inset-0 z-50 bg-background" role="status">
      <AuthScreen note={note} title="Updating">
        <LoaderCircleIcon className="mx-auto size-5 animate-spin text-muted-foreground" />
      </AuthScreen>
    </div>
  )
}
