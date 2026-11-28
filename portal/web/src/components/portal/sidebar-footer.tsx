import { useRef, useState } from "react";
import { Popover } from "radix-ui";
import { ArrowDownToLineIcon, LoaderCircleIcon, MoonIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appVersion, canCheck, checkForUpdate, installDesktopUpdate, useDesktopUpdate } from "@/lib/desktop-update";
import { useReleaseUpdate } from "@/lib/release-update";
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

function versionLabel(version: string) {
  return /^v?(\d+\.\d+\.\d+)(?:[-+]|$)/i.exec(version)?.[1] ?? version;
}

function buildKind(version: string) {
  if (/(?:^|[-+.])nightly(?:$|[-+.])/i.test(version)) return "Nightly build";
  if (/\+(?:handoff\.|[a-f0-9]{7,40}(?:-dirty)?$)/i.test(version)) return "Local build";
  return /^v?\d+\.\d+\.\d+-/.test(version) ? "Prerelease build" : null;
}

/** The running Nako Agent's version; hover, focus or tap shows the full build. A newer release gets its update button beside it. */
export function AgentVersion({ version, sessions }: { version: AgentBuild; sessions: SessionRow[] }) {
  const [open, setOpen] = useState(false);
  const release = useReleaseUpdate();
  const retiring = version.retiring ?? [];
  const kind = buildKind(version.version);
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
          <span className="max-w-24 truncate">{versionLabel(version.version)}</span>
          {kind && <MoonIcon aria-hidden="true" className="ml-1 size-3" />}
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
            <div className="mb-0.5 font-medium">{kind ?? "Nako Agent"}</div>
            <div className="break-all text-muted-foreground">{version.version}</div>
            {version.build !== version.version && <div className="break-all text-muted-foreground">{version.build}</div>}
            {version.queued && <div className="mt-2">Restart queued for {version.queued}</div>}
            {release?.updating && <div className="mt-2">Updating to {release.latest}</div>}
            {release?.error && <div className="mt-2 text-destructive" role="alert">{release.error}</div>}
            {retiring.map(slot => (
              <section key={slot.instance} className="mt-2 border-t pt-2">
                <div className="font-medium">Finishing on <span title={slot.version}>{versionLabel(slot.version)}</span> · PID {slot.instance}</div>
                <ul className="mt-1 space-y-1">
                  {slot.threads.map(thread => {
                    const chat = sessions.find(row => row.id === thread.id);
                    return (
                      <li key={thread.id} className="break-words">
                        {chat ? (
                          <a href={`#/c/${encodeURIComponent(chat.id)}`} className="block max-w-72 truncate underline underline-offset-2" title={chat.title} onClick={() => setOpen(false)}>
                            {chat.title}
                          </a>
                        ) : <span className="block max-w-72 truncate" title={thread.title}>{thread.title}</span>}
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
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {release?.updating ? (
        <span aria-label={`Updating to ${release.latest}`} className="inline-flex size-9 items-center justify-center text-muted-foreground" role="status" title={`Updating to ${release.latest}`}>
          <LoaderCircleIcon className="size-4 animate-spin" />
        </span>
      ) : release?.available && release.latest && (
        <Button
          aria-label={`Update Nako to ${release.latest}`}
          className="text-primary hover:text-primary"
          onClick={release.update}
          size="icon"
          title={release.error ? `Update Nako to ${release.latest} (last try: ${release.error})` : `Update Nako to ${release.latest}`}
          variant="ghost"
        >
          <ArrowDownToLineIcon />
        </Button>
      )}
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
