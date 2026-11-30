import { useRef, useState } from "react";
import { Popover } from "radix-ui";
import { ArrowDownToLineIcon, LoaderCircleIcon, MoonIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { appVersion, canCheck, checkForUpdate, installDesktopUpdate, useDesktopUpdate } from "@/lib/desktop-update";
import { type CheckState, useReleaseUpdate } from "@/lib/release-update";
import type { AgentBuild, SessionRow } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useDrawer } from "./drawer";
import { PANEL, SHEET, SlideToConfirm } from "./panel";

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

/** A build short enough for one row: the version, plus the commit for builds that share it. */
function shortBuild(version: string) {
  const commit = /[.+]([a-f0-9]{7,40})(?:-dirty)?$/i.exec(version)?.[1];
  return commit ? `${versionLabel(version)} (${commit.slice(0, 7)})` : versionLabel(version);
}

function buildKind(version: string) {
  if (/(?:^|[-+.])nightly(?:$|[-+.])/i.test(version)) return "Nightly build";
  if (/\+(?:handoff\.|[a-f0-9]{7,40}(?:-dirty)?$)/i.test(version)) return "Local build";
  return /^v?\d+\.\d+\.\d+-/.test(version) ? "Prerelease build" : null;
}

/** What a check the owner asked for says, across Nako and an app that updates itself; null shows the version. */
function checkLabel(agent: CheckState | null | undefined, app: string | undefined, found: boolean): CheckState | null {
  if (agent === "checking" || app === "checking") return "checking";
  if (agent === "error" || app === "error") return "error";
  if (found) return null;
  return agent === "latest" || app === "latest" ? "latest" : null;
}

type Release = ReturnType<typeof useReleaseUpdate>;
type AppStatus = ReturnType<typeof useDesktopUpdate>;

/** One check for Nako's release channel and an app that updates itself, and what it says so far. */
function useUpdateCheck(release: Release, app: AppStatus) {
  const state = app?.state;
  const check = () => {
    if (release && release.checked !== "checking") void release.check();
    if (canCheck() && state !== "checking" && state !== "installing") checkForUpdate();
  };
  return { checked: checkLabel(release?.checked, state, Boolean(release?.available)), check };
}

/** What one Update would install: Nako's newer release and the app's own update, whichever are waiting. */
function pendingUpdates(release: Release, app: AppStatus) {
  const rows: { name: string; from: string; to: string }[] = [];
  if (release?.available && release.latest && !release.updating) rows.push({ name: "Nako", from: release.installed, to: release.latest });
  if (app?.state === "ready" && app.version) rows.push({ name: "App", from: appVersion ?? "", to: app.version });
  return rows;
}

/** Every waiting update in one list, confirmed with one button (a slide on phones, so a stray tap can't restart anything). */
function UpdateDialog({ open, onOpenChange, release, rows }: {
  open: boolean; onOpenChange: (open: boolean) => void; release: Release; rows: ReturnType<typeof pendingUpdates>;
}) {
  const { phone } = useDrawer();
  const restarts = rows.length > 1 ? "Nako and the app restart when they're done." : rows[0]?.name === "App" ? "The app restarts when it's done." : "Nako restarts when it's done.";
  const update = () => {
    onOpenChange(false);
    if (rows.some(row => row.name === "Nako")) void release?.update();
    if (rows.some(row => row.name === "App")) installDesktopUpdate();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={phone ? SHEET : PANEL} showCloseButton={false} onOpenAutoFocus={(event) => event.preventDefault()}>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <DialogTitle className="font-medium text-base">Updates ready</DialogTitle>
            <DialogDescription className="text-xs">{restarts}</DialogDescription>
          </div>
          <DialogClose asChild>
            <Button aria-label="Close" className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost"><XIcon /></Button>
          </DialogClose>
        </div>
        <div className="space-y-1.5">
          {rows.map(row => (
            <div key={row.name} className="flex items-center justify-between gap-3 rounded-2xl border px-3 py-2.5 text-sm">
              <span>{row.name}</span>
              <span className="truncate text-muted-foreground text-xs tabular-nums" title={`${row.from} → ${row.to}`}>
                {row.from && `${shortBuild(row.from)} → `}{shortBuild(row.to)}
              </span>
            </div>
          ))}
        </div>
        {rows.some(row => row.name === "Nako") && release?.changes && release.changes.length > 0 && (
          <div className="max-h-56 overflow-y-auto text-xs">
            <p className="mb-1 font-medium">What's new</p>
            <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
              {release.changes.map((change, index) => <li key={index}>{change}</li>)}
            </ul>
          </div>
        )}
        {release?.error && <p className="text-destructive text-xs" role="alert">Last try: {release.error}</p>}
        {phone ? (
          <SlideToConfirm key={String(open)} label="Slide to update" disabled={!rows.length} onConfirm={update} />
        ) : (
          <div className="flex justify-end gap-2">
            <DialogClose asChild><Button size="sm" variant="ghost">Cancel</Button></DialogClose>
            <Button size="sm" disabled={!rows.length} onClick={update}>Update</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The running Nako Agent's version; hover, focus or tap shows the full build. Clicking it checks Nako and the app for updates; once one is waiting, an arrow joins the version and clicking opens the update list. */
export function AgentVersion({ version, sessions }: { version: AgentBuild; sessions: SessionRow[] }) {
  const [open, setOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const release = useReleaseUpdate();
  const app = useDesktopUpdate();
  const { checked, check } = useUpdateCheck(release, app);
  const rows = pendingUpdates(release, app);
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
          onClick={(event) => {
            if (rows.length) {
              event.preventDefault();
              clearTimeout(leave.current);
              setOpen(false);
              setUpdating(true);
              return;
            }
            check();
            if (event.detail === 0 || (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === "mouse")) { event.preventDefault(); enter(); }
          }}
        >
          {checked ? (
            <span role="status">{CHECK_LABEL[checked]}</span>
          ) : (
            <>
              <span className="max-w-24 truncate">{versionLabel(version.version)}</span>
              {kind && <MoonIcon aria-hidden="true" className="ml-1 size-3" />}
              {release?.updating ? (
                <LoaderCircleIcon aria-label={`Updating to ${release.latest}`} className="ml-1.5 size-3.5 animate-spin" role="status" />
              ) : rows.length > 0 && (
                <ArrowDownToLineIcon aria-label="Updates ready" className="ml-1.5 size-3.5 text-primary" role="img" />
              )}
            </>
          )}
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
      <UpdateDialog open={updating && rows.length > 0} onOpenChange={setUpdating} release={release} rows={rows} />
    </>
  );
}
