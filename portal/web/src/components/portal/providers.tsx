import { CheckIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon, KeyRoundIcon, PlusIcon, SearchIcon, TerminalIcon, Trash2Icon, UserRoundIcon } from "lucide-react"
import { memo, useEffect, useRef, useState } from "react"
import { Button, Dialog, DialogContent, DialogDescription } from "nakomponents"
import { Skullet } from "@/components/ui/skeleton"
import {
  type Account, type AccountResult, type AccountSignIn, cancelAccountSignIn, finishAccountSignIn,
  pollAccountSignIn, pollSignIn, type Provider, reloadProviders, removeAccount, removeProviderKey,
  setProviderKey, type SignIn, startAccountSignIn, startSignIn, useProviders,
} from "@/lib/providers"
import { cn } from "@/lib/utils"
import { ProviderMark } from "./provider-mark"
import { CHECK_MS } from "./secrets"
import { MaskedValueField, SETTINGS_PANEL, SettingsHeading, useSettingsSave } from "./settings-dialog"
import { ProviderListHeader } from "./settings-loading"

const SAVED_MS = 1100
const words = (text: string) => text.toLowerCase().replace(/[_\-./]+/g, " ").trim()

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      aria-label={label} className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost"
      onClick={async () => { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500) }}
    >
      {copied ? <CheckIcon className="text-primary" /> : <CopyIcon />}
    </Button>
  )
}

function OpenSignInButton({ url }: { url?: string }) {
  return (
    <Button asChild className="rounded-full" size="sm">
      <a href={url} rel="noreferrer" target="_blank">Open sign-in page<ExternalLinkIcon /></a>
    </Button>
  )
}

function DeviceCodeBlock({ description, code, waiting, url }: { description: string; code: string; waiting: string; url?: string }) {
  return (
    <>
      <DialogDescription className="px-1 text-foreground">{description}</DialogDescription>
      <div className="flex h-16 items-center justify-center gap-2 rounded-[22px] border bg-background font-mono font-medium text-2xl tracking-[0.12em]">
        {code}
        <CopyButton label="Copy code" value={code} />
      </div>
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-2 text-muted-foreground text-xs"><span className="size-2 rounded-full bg-primary/70" />{waiting}</span>
        <span className="flex-1" />
        <OpenSignInButton url={url} />
      </div>
    </>
  )
}

/** Waiting on the provider's own page: the code to type there, and nothing to do until it's done. */
const SignInPanel = memo(function SignInPanel({ provider, onDone, onError }: { provider: Provider; onDone: () => void; onError: (message: string) => void }) {
  const [started, setStarted] = useState<SignIn | null>(null)
  const [status, setStatus] = useState<"starting" | "pending" | "error">("starting")
  const [message, setMessage] = useState("")

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const signIn = await startSignIn(provider.slug)
        if (!live) return
        setStarted(signIn)
        setStatus("pending")
      } catch (e) {
        if (!live) return
        setStatus("error")
        setMessage((e as Error).message)
        onError((e as Error).message)
      }
    })()
    return () => { live = false }
  }, [provider.slug, onError])

  useEffect(() => {
    if (!started || status !== "pending") return
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const state = await pollSignIn(provider.slug, started.session_id)
          if (state.status === "approved") { setStatus("error"); setMessage(""); void reloadProviders().then(onDone) }
          else if (state.status !== "pending") { setStatus("error"); setMessage(state.error || `The sign-in ${state.status}. Try again.`) }
        } catch (e) {
          setStatus("error")
          setMessage((e as Error).message)
        }
      })()
    }, Math.max(2, started.poll_interval || 5) * 1000)
    return () => window.clearInterval(timer)
  }, [started, status, provider.slug, onDone])

  return (
    <>
      <SettingsHeading icon={<KeyRoundIcon className="size-4 shrink-0 text-primary" />} title={provider.label} />
      {status === "pending" && started ? (
        <DeviceCodeBlock code={started.user_code} description="Enter this code on the sign-in page. The account is shared by every profile." url={started.verification_url} waiting="Waiting for you to approve" />
      ) : status === "error" && !message ? (
        <p className="flex items-center gap-2 px-1 text-sm">
          <span className="grid size-5 place-items-center rounded-full bg-primary/15 text-primary"><CheckIcon className="size-3 stroke-[2.6]" /></span>
          <span><span className="font-medium">{provider.label}</span> <span className="text-muted-foreground">connected</span></span>
        </p>
      ) : status === "error" ? (
        <p className="px-1 text-destructive text-sm">{message}</p>
      ) : (
        <p className="px-1 text-muted-foreground text-sm">Asking {provider.label} for a code…</p>
      )}
    </>
  )
})

function CommandPanel({ provider }: { provider: Provider }) {
  return (
    <>
      <SettingsHeading icon={<TerminalIcon className="size-4 shrink-0 text-primary" />} title={provider.label} />
      <DialogDescription className="px-1 text-foreground">{provider.label} signs in from a terminal on this machine.</DialogDescription>
      <div className="flex items-center gap-1 rounded-[22px] border bg-background py-1.5 pr-1.5 pl-4">
        <code className="min-w-0 flex-1 truncate font-mono text-sm">{provider.command}</code>
        <CopyButton label="Copy command" value={provider.command} />
      </div>
    </>
  )
}

function KeyPanel({ provider, onClose, onError }: { provider: Provider; onClose: () => void; onError: (message: string) => void }) {
  const [replacing, setReplacing] = useState(false)
  const [done, setDone] = useState(false)
  const { busy, run } = useSettingsSave(reloadProviders, onError)
  const save = async (value: string) => {
    if (!(await run(() => setProviderKey(provider.slug, value)))) return
    setDone(true)
    if (provider.connected) setTimeout(() => { setDone(false); setReplacing(false) }, CHECK_MS + 150)
    else setTimeout(onClose, CHECK_MS + SAVED_MS)
  }
  const remove = async () => {
    if (!confirm(`Remove this key? ${provider.label} stops working until you add another.`)) return
    if (await run(() => removeProviderKey(provider.slug))) onClose()
  }
  if (!provider.connected) {
    return (
      <>
        <SettingsHeading icon={<KeyRoundIcon className="size-4 shrink-0 text-primary" />} title={provider.label} />
        <DialogDescription className="px-1 text-foreground">{done ? "Saved." : "Paste your API key. It's saved to the profile you're using."}</DialogDescription>
        <MaskedValueField busy={busy} done={done} label={`Key for ${provider.label}`} onSave={save} placeholder="Paste your API key" trim />
        {!done && provider.signup_url && (
          <p className="px-1 text-muted-foreground text-xs">
            Get one at{" "}
            <a className="text-foreground underline underline-offset-3 decoration-input" href={provider.signup_url} rel="noreferrer" target="_blank">
              {provider.signup_url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
            </a>
          </p>
        )}
      </>
    )
  }
  return (
    <>
      <SettingsHeading icon={<KeyRoundIcon className="size-4 shrink-0 text-primary" />} title={provider.label} />
      {replacing
        ? <MaskedValueField busy={busy} done={done} label={`New key for ${provider.label}`} onSave={save} placeholder="Paste your API key" trim />
        : <p className="px-1 text-muted-foreground text-sm">An API key is saved for this profile.</p>}
      <div className="flex items-center gap-2 pt-1">
        <Button className="px-2 text-destructive hover:text-destructive" disabled={busy} onClick={remove} size="sm" variant="ghost">Remove</Button>
        <span className="flex-1" />
        {replacing
          ? <Button onClick={() => setReplacing(false)} size="sm" variant="ghost">Cancel</Button>
          : <Button className="rounded-full" onClick={() => setReplacing(true)} size="sm" variant="outline">Replace key</Button>}
      </div>
    </>
  )
}

const accountTitle = (a: Account) => a.email || a.label
const accountLine = (a: Account) =>
  [a.email && a.label !== a.email ? a.label : "", a.plan, a.signed_in ? "signed in" : "signed out"].filter(Boolean).join(" · ")

type AccountView = { kind: "list"; notice?: AccountResult } | { kind: "signin"; target?: string }

function AccountsPanel({ provider, onError }: { provider: Provider; onError: (message: string) => void }) {
  const [view, setView] = useState<AccountView>({ kind: "list" })
  const [removing, setRemoving] = useState<string | null>(null)
  const accounts = provider.accounts ?? []
  const remove = async (a: Account) => {
    if (!confirm(`Remove ${accountTitle(a)}? ${provider.label} stops using it until you sign in to it again.`)) return
    setRemoving(a.id)
    try { await removeAccount(provider.slug, a.id); setView({ kind: "list" }); await reloadProviders() }
    catch (e) { onError((e as Error).message) }
    finally { setRemoving(null) }
  }
  return (
    <>
      <SettingsHeading icon={<UserRoundIcon className="size-4 shrink-0 text-primary" />} title={provider.label} />
      {view.kind === "signin" ? (
        <AccountSignInFlow key={view.target ?? "new"} onDone={result => setView({ kind: "list", notice: result })} onError={onError} provider={provider} target={view.target} />
      ) : (
        <>
          {view.notice && (
            <p className="flex items-center gap-2 px-1 text-sm" data-account-notice={view.notice.outcome}>
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-primary/15 text-primary"><CheckIcon className="size-3 stroke-[2.6]" /></span>
              <span className="min-w-0">
                {view.notice.outcome === "added" ? "Added " : "Refreshed "}
                <span className="font-medium">{view.notice.email || view.notice.label}</span>
                {view.notice.outcome === "added" ? (view.notice.plan ? ` (${view.notice.plan})` : "") : ". It was already here, so nothing was added."}
              </span>
            </p>
          )}
          <div className="flex flex-col">
            {accounts.map(a => (
              <div className="flex items-center gap-3 px-1 py-2" data-account={a.id} key={a.id}>
                <span className={cn("size-2 shrink-0 rounded-full", a.signed_in ? "bg-primary" : "border-[1.5px] border-muted-foreground")} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{accountTitle(a)}</span>
                  <span className="block truncate text-muted-foreground text-xs">{accountLine(a)}</span>
                </span>
                <Button className={cn("rounded-full", a.signed_in && "text-muted-foreground")} onClick={() => setView({ kind: "signin", target: a.id })} size="sm" variant={a.signed_in ? "ghost" : "outline"}>
                  {a.signed_in ? "Sign in again" : "Sign in"}
                </Button>
                {a.removable && (
                  <Button aria-label={`Remove ${accountTitle(a)}`} className="rounded-full text-muted-foreground hover:text-destructive" disabled={removing !== null} onClick={() => void remove(a)} size="icon-sm" title="Remove" variant="ghost">
                    <Trash2Icon />
                  </Button>
                )}
              </div>
            ))}
            {!accounts.length && <p className="px-1 py-2 text-muted-foreground text-sm">No accounts yet.</p>}
          </div>
          <div className="flex justify-end pt-1">
            <Button className="rounded-full" onClick={() => setView({ kind: "signin" })} size="sm" variant="outline"><PlusIcon />Add an account</Button>
          </div>
        </>
      )}
    </>
  )
}

function AccountSignInFlow({ provider, target, onDone, onError }: {
  provider: Provider; target?: string; onDone: (result: AccountResult) => void; onError: (message: string) => void
}) {
  const [started, setStarted] = useState<AccountSignIn | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const finished = useRef(false)
  const reportError = useRef(onError)
  reportError.current = onError

  useEffect(() => {
    let live = true
    let attempt = ""
    void (async () => {
      try {
        const signIn = await startAccountSignIn(provider.slug, target)
        attempt = signIn.attempt
        if (live) setStarted(signIn)
        else void cancelAccountSignIn(provider.slug, attempt).catch(() => {})
      } catch (e) {
        if (!live) return
        setMessage((e as Error).message)
        reportError.current((e as Error).message)
      }
    })()
    return () => {
      live = false
      if (attempt && !finished.current) void cancelAccountSignIn(provider.slug, attempt).catch(() => {})
    }
  }, [provider.slug, target])

  const done = (result: AccountResult) => { finished.current = true; void reloadProviders().then(() => onDone(result)) }

  useEffect(() => {
    if (!started || started.mode !== "code") return
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const state = await pollAccountSignIn(provider.slug, started.attempt)
          if (state.status === "done" && state.result) { window.clearInterval(timer); done(state.result) }
          else if (state.status !== "pending") { window.clearInterval(timer); finished.current = true; setMessage(state.error || `The sign-in ${state.status}. Try again.`) }
        } catch (e) {
          window.clearInterval(timer)
          setMessage((e as Error).message)
        }
      })()
    }, Math.max(2, started.poll_interval || 5) * 1000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, provider.slug])

  const redeem = async (code: string) => {
    if (!started) return
    setBusy(true); setMessage("")
    try { done(await finishAccountSignIn(provider.slug, started.attempt, code)) }
    catch (e) { finished.current = true; setMessage((e as Error).message) }
    finally { setBusy(false) }
  }

  if (message) return <p className="px-1 text-destructive text-sm">{message}</p>
  if (!started) return <p className="px-1 text-muted-foreground text-sm">Asking {provider.label} for a sign-in link…</p>
  if (started.mode === "code") {
    return <DeviceCodeBlock code={started.user_code ?? ""} description="Enter this code on the sign-in page." url={started.verification_url} waiting="Waiting for you to sign in" />
  }
  return (
    <>
      <DialogDescription className="px-1 text-foreground">Sign in with the account to add or refresh, then paste the code it shows you.</DialogDescription>
      <div className="flex justify-end"><OpenSignInButton url={started.url} /></div>
      <MaskedValueField busy={busy} label={`Sign-in code for ${provider.label}`} onSave={redeem} placeholder="Paste the code" trim />
      <p className="px-1 text-muted-foreground text-xs">An account that's already here gets its sign-in refreshed. A new one is added.</p>
    </>
  )
}

function AddPanel({ rows, onPick }: { rows: Provider[]; onPick: (provider: Provider) => void }) {
  const [query, setQuery] = useState("")
  const typed = words(query)
  const shown = typed ? rows.filter(r => words(`${r.label} ${r.slug} ${r.description}`).includes(typed)) : rows
  const accounts = shown.filter(r => r.kind !== "key")
  const keys = shown.filter(r => r.kind === "key")
  const row = (provider: Provider) => (
    <button className="flex w-full items-center gap-3 rounded-md px-1 py-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent" key={provider.slug} onClick={() => onPick(provider)} type="button">
      <ProviderMark className="size-[18px]" slug={provider.slug} />
      <span className="min-w-0 flex-1 truncate">{provider.label}</span>
      {provider.connected && <CheckIcon className="size-4 text-primary" />}
      <ChevronRightIcon className="size-4 text-muted-foreground" />
    </button>
  )
  return (
    <>
      <SettingsHeading title="Add a provider" />
      <label className="flex h-10 items-center gap-2 rounded-full border border-input bg-background px-3.5">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <input aria-label="Search providers" className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground" onChange={e => setQuery(e.target.value)} placeholder="Search providers" spellCheck={false} value={query} />
      </label>
      <div className="-mx-4 max-h-[60vh] overflow-y-auto px-4">
        {accounts.length > 0 && <p className="pt-1 pb-1 text-muted-foreground text-xs">Sign in with an account</p>}
        {accounts.map(row)}
        {keys.length > 0 && <p className="pt-3 pb-1 text-muted-foreground text-xs">API key</p>}
        {keys.map(row)}
        {!shown.length && <p className="py-3 text-muted-foreground text-sm">Nothing matches {query.trim()}.</p>}
      </div>
    </>
  )
}

type Open = { kind: "provider"; slug: string } | { kind: "add" } | null

const SAMPLE_PROVIDERS: Provider[] = [
  { slug: "claude-subscription-directsdk-experimental", label: "Claude Subscription", description: "", kind: "cli", command: "", connected: true, source: "", env_var: "", env_vars: [], signup_url: "" },
  { slug: "openai-codex", label: "ChatGPT or Codex Subscription", description: "", kind: "signin", command: "", connected: true, source: "", env_var: "", env_vars: [], signup_url: "" },
  { slug: "openrouter", label: "OpenRouter", description: "", kind: "key", command: "", connected: true, source: "", env_var: "", env_vars: [], signup_url: "" },
]

/** Settings > Providers: what Hermes can run on, what's set up, and adding the rest. */
export function ProvidersSettings({ onError }: { onError: (message: string) => void }) {
  const providers = useProviders()
  const [open, setOpen] = useState<Open>(null)
  if (providers === false) return <p className="text-muted-foreground text-sm">Unavailable on this portal.</p>
  const current = providers && open?.kind === "provider" ? providers.find(p => p.slug === open.slug) : undefined
  const close = () => setOpen(null)
  return (
    <>
      <ProviderListHeader onAdd={providers ? () => setOpen({ kind: "add" }) : undefined} />
      <Skullet data={providers} id="settings-providers" label="Loading providers…" sample={SAMPLE_PROVIDERS}>
        {rows => {
          const connected = rows.filter(p => p.connected || (p.accounts?.length ?? 0) > 0)
          return (
            <div className="flex flex-col">
              {connected.map(p => (
                <button className="flex w-full items-center gap-3 rounded-md px-1 py-2.5 text-left outline-none hover:bg-accent focus-visible:bg-accent" key={p.slug} onClick={() => setOpen({ kind: "provider", slug: p.slug })} type="button">
                  <ProviderMark className="size-[18px]" slug={p.slug} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{p.label}</span>
                    <span className="block truncate text-muted-foreground text-xs">{p.kind === "key" ? "API key" : p.accounts?.some(a => !a.signed_in) ? "needs sign-in" : "signed in"}</span>
                  </span>
                  <ChevronRightIcon className="size-4 text-muted-foreground" />
                </button>
              ))}
              {!connected.length && <p className="px-1 py-2 text-muted-foreground text-sm">Nothing set up yet.</p>}
            </div>
          )
        }}
      </Skullet>
      {providers && (
        <Dialog onOpenChange={next => !next && close()} open={open !== null}>
          <DialogContent className={SETTINGS_PANEL} data-provider-panel={open?.kind === "add" ? "add" : current?.slug || ""} onOpenAutoFocus={e => e.preventDefault()} showCloseButton={false}>
            {open?.kind === "add" ? (
              <AddPanel onPick={provider => setOpen({ kind: "provider", slug: provider.slug })} rows={providers} />
            ) : current ? (
              current.accounts ? <AccountsPanel key={current.slug} onError={onError} provider={current} />
                : current.kind === "key" ? <KeyPanel key={current.slug} onClose={close} onError={onError} provider={current} />
                  : current.kind === "signin" ? <SignInPanel key={current.slug} onDone={close} onError={onError} provider={current} />
                    : <CommandPanel key={current.slug} provider={current} />
            ) : null}
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
