import { useRef, useState } from "react";
import { Popover } from "radix-ui";
import { ArrowDownToLineIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appVersion, canCheck, checkForUpdate, installDesktopUpdate, useDesktopUpdate } from "@/lib/desktop-update";
import type { AgentBuild, SessionRow } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Green while the portal and nako are both reachable, amber while this page reconnects to the portal, red while nako is offline. */
export function ConnectionDot({
  connected,
  linked,
}: {
  connected: boolean;
  linked: boolean;
}) {
  const [color, label] = !connected
    ? ["bg-destructive", "nako is offline"]
    : !linked
      ? ["bg-amber-500 animate-pulse", "reconnecting"]
      : ["bg-emerald-500", "connected"];
  return (
    <span
      aria-label={label}
      className={cn("ml-2 size-2 shrink-0 rounded-full", color)}
      role="status"
      title={label}
    />
  );
}

const CHECK_LABEL = {
  checking: "checking…",
  latest: "up to date",
  error: "couldn't check",
} as const;

/** The running Nako Agent's version; hover, focus or tap shows the full build. */
export function AgentVersion({ version, sessions }: { version: AgentBuild; sessions: SessionRow[] }) {
  const [open, setOpen] = useState(false);
  const retiring = version.retiring ?? [];
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const enter = () => {
    clearTimeout(leave.current);
    setOpen(true);
  };
  const exit = () => {
    leave.current = setTimeout(() => setOpen(false), 180);
  };
  return (
    <>
      {appVersion && <span aria-hidden="true" className="text-muted-foreground text-xs">·</span>}
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          aria-label={version.queued ? `Restart queued: ${version.queued}` : `Nako Agent ${version.version} build details`}
          className="ml-1 inline-flex min-h-9 shrink-0 items-center rounded-md px-1.5 text-muted-foreground text-xs tabular-nums hover:bg-accent focus-visible:bg-accent"
          onPointerEnter={(event) => { if (event.pointerType === "mouse") enter(); }}
          onPointerLeave={(event) => { if (event.pointerType === "mouse") exit(); }}
          onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) enter(); }}
          onBlur={(event) => {
            if (!event.relatedTarget || !document.getElementById(event.currentTarget.getAttribute("aria-controls") ?? "")?.contains(event.relatedTarget)) exit();
          }}
          onClick={(event) => { if (event.detail === 0 || (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === "mouse")) { event.preventDefault(); enter(); } }}
        >
          {(version.queued || retiring.length > 0) && <RefreshCwIcon aria-hidden="true" className="mr-1 size-3 motion-safe:animate-[spin_3s_linear_infinite]" />}
          {version.queued ?? version.version}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            aria-label="Nako Agent build"
            className="z-50 max-h-[min(70vh,32rem)] overflow-y-auto max-w-[min(26rem,calc(100vw-1rem))] rounded-lg border bg-popover px-3 py-2 text-xs shadow-md"
            side="top"
            sideOffset={6}
            collisionPadding={8}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onPointerEnter={(event) => { if (event.pointerType === "mouse") enter(); }}
            onPointerLeave={(event) => { if (event.pointerType === "mouse") exit(); }}
          >
            <div className="mb-0.5 font-medium">{retiring.length ? `New turns are running on ${version.version}` : version.queued ? "Restart queued" : "Nako Agent"}</div>
            {retiring.map(slot => (
              <section key={slot.instance} className="mt-2 border-t pt-2">
                <div className="font-medium">Finishing on {slot.version} · PID {slot.instance}</div>
                <ul className="mt-1 space-y-1">
                  {slot.threads.map(thread => {
                    const chat = sessions.find(row => row.id === thread.id);
                    return (
                      <li key={thread.id} className="break-words">
                        {chat ? (
                          <a href={`#/c/${encodeURIComponent(chat.id)}`} className="underline underline-offset-2" onClick={() => setOpen(false)}>
                            {chat.title}
                          </a>
                        ) : thread.title}
                        <div className="text-muted-foreground">
                          {thread.platform} · {thread.profile} profile{thread.tools.length > 0 && ` · Running ${thread.tools.join(", ")}`}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {!slot.threads.length && <span className="text-muted-foreground">Finishing a gateway request</span>}
              </section>
            ))}
            {!retiring.length && <div className="break-all text-muted-foreground">{version.queued ? `${version.queued} takes over once the current turn finishes.` : version.build}</div>}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}

/** The app's version; in an app that updates itself, clicking it checks, and a found update gets its button beside it. */
export function AppVersion() {
  const update = useDesktopUpdate();
  if (!appVersion) return <span />;
  const state = update?.state;
  const label =
    (state === "checking" || state === "latest" || state === "error"
      ? CHECK_LABEL[state]
      : null) ?? `v${appVersion}`;
  const ready =
    (state === "ready" || state === "installing") && update?.version;
  return (
    <div className="flex min-w-0 items-center">
      {canCheck() ? (
        <button
          className="rounded-md px-2 py-1 text-muted-foreground text-xs tabular-nums hover:bg-accent hover:text-foreground disabled:pointer-events-none"
          disabled={state === "checking" || state === "installing"}
          onClick={checkForUpdate}
          title={update?.error ?? "Check for updates"}
          type="button"
        >
          {label}
        </button>
      ) : (
        <span className="px-2 text-muted-foreground text-xs tabular-nums">
          {label}
        </span>
      )}
      {ready && (
        <Button
          aria-label={`Update to ${update.version}`}
          className="text-primary hover:text-primary"
          onClick={installDesktopUpdate}
          size="icon"
          title={
            update.error
              ? `Update to ${update.version} (last try: ${update.error})`
              : `Update to ${update.version}`
          }
          variant="ghost"
        >
          <ArrowDownToLineIcon />
        </Button>
      )}
    </div>
  );
}
