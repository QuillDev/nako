import { ArrowUpIcon, EyeIcon, EyeOffIcon, XIcon } from "lucide-react"
import { Button, DialogClose, DialogHeader, DialogTitle } from "nakomponents"
import { useState, type ReactNode } from "react"
import { SavedCheck } from "./secrets"

export const SETTINGS_PANEL =
  "gap-3 rounded-[22px] bg-card p-4 sm:max-w-[440px] max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none max-sm:pb-[max(1.75rem,env(safe-area-inset-bottom))] max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:zoom-out-100 max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=closed]:slide-out-to-bottom"

export function CloseButton() {
  return (
    <DialogClose asChild>
      <Button aria-label="Close" className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost">
        <XIcon />
      </Button>
    </DialogClose>
  )
}

export function SettingsHeading({ title, icon, mono, children }: { title: string; icon?: ReactNode; mono?: boolean; children?: ReactNode }) {
  return (
    <DialogHeader className="flex-row items-center gap-2 text-left">
      {icon}
      <DialogTitle className={`min-w-0 flex-1 truncate font-medium text-sm leading-8 ${mono ? "font-mono" : ""}`}>{title}</DialogTitle>
      {children}
      <CloseButton />
    </DialogHeader>
  )
}

export function MaskedValueField({ label, onSave, busy, done = false, focus = true, trim = false, placeholder = "Paste the value" }: { label: string; onSave: (value: string) => void; busy: boolean; done?: boolean; focus?: boolean; trim?: boolean; placeholder?: string }) {
  const [value, setValue] = useState("")
  const [shown, setShown] = useState(false)
  const submitted = trim ? value.trim() : value
  return (
    <form
      className="flex items-center gap-1 rounded-[22px] border border-primary/35 bg-background py-1.5 pr-1.5 pl-4 has-[input:focus-visible]:border-primary/60"
      data-secret-request={label}
      onSubmit={e => {
        e.preventDefault()
        if (submitted && !busy) onSave(submitted)
      }}
    >
      <input
        aria-label={label}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        autoFocus={focus}
        className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        data-1p-ignore
        data-autofocus={focus && !trim ? "" : undefined}
        onChange={e => setValue(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        type={shown ? "text" : "password"}
        value={value}
      />
      <Button aria-label={shown ? "Hide" : "Show"} className="rounded-full text-muted-foreground" onClick={() => setShown(s => !s)} size="icon-sm" type="button" variant="ghost">
        {shown ? <EyeOffIcon /> : <EyeIcon />}
      </Button>
      <Button aria-label={done ? "Saved" : "Save"} className="rounded-full disabled:opacity-100" disabled={!submitted || busy || done} size="icon-sm" type="submit">
        {done ? <SavedCheck /> : <ArrowUpIcon />}
      </Button>
    </form>
  )
}

export function useSettingsSave(reload: () => Promise<void>, onError: (m: string) => void) {
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      await reload()
      return true
    } catch (e) {
      onError((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}
