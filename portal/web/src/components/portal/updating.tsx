import { LoaderCircleIcon } from "lucide-react"
import { useDesktopUpdate } from "@/lib/desktop-update"
import { useRunningUpdate } from "@/lib/release-update"
import { AuthScreen } from "./auth-screen"

/** Covers the app while it or Nako installs an update, so a restart (or Homebrew's build) never looks like a crash. */
export function UpdatingScreen() {
  const update = useDesktopUpdate()
  const release = useRunningUpdate()
  const installing = update?.state === "installing"
  if (!installing && !release) return null
  const note = installing
    ? update.brew
      ? `Homebrew is building ${update.version}. This takes a few minutes; Nako reopens when it's done.`
      : `Installing ${update.version}. Nako restarts when it's done.`
    : `Installing ${release?.to ?? "the update"}. Nako comes back when it's done.`
  return (
    <div aria-live="polite" className="fixed inset-0 z-50 bg-background" role="status">
      <AuthScreen note={note} title="Updating">
        <LoaderCircleIcon className="mx-auto size-5 animate-spin text-muted-foreground" />
      </AuthScreen>
    </div>
  )
}
