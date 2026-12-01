import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation"
import { Message, MessageContent } from "@/components/ai-elements/message"
import { Skullet } from "@/components/ui/skeleton"
import { navigate, type Portal } from "@/hooks/use-portal"
import { inBubble } from "@/lib/bubble"
import { useGroupOverview } from "@/lib/group-overview"
import { retryMarkdown, useMarkdown, useMarkdownError } from "@/lib/markdown"
import { sourceName } from "@/lib/outside"
import { mergeHistoryWithSent, pendingMessages } from "@/lib/portal-state"
import { usePresence } from "@/lib/presence"
import type { ChatGroup } from "@/lib/types"
import { ChatEnvironments } from "./chat-environments"
import { ChatFind } from "./chat-find"
import { ChatPrs } from "./chat-prs"
import { Composer } from "./composer"
import { GroupBackChip, GroupComposerDock } from "./group-dock"
import { PageHeader } from "./header"
import { Presence } from "./presence"
import { Processes } from "./processes"
import { Requests } from "./requests"
import { ComposerPlaceholder } from "./screen-loading"
import { SecretDock } from "./secrets"
import { Transcript } from "./transcript"

const ChatHeader = memo(function ChatHeader({ title, session, group, leadSession, prefetch, running, environments, prs }: {
  title: string; session: string; group?: ChatGroup | null; leadSession?: string | null
  prefetch?: (session: string) => void; running: boolean; environments: boolean; prs: boolean
}) {
  return (
    <PageHeader title={title}>
      {!inBubble && (
        <>
          {group && leadSession && leadSession !== session && prefetch && <GroupBackChip group={group} leadSession={leadSession} prefetch={prefetch} />}
          {prs && <ChatPrs key={`prs:${session}`} session={session} />}
          {environments && <ChatEnvironments session={session} />}
          <Processes key={session} running={running} session={session} />
        </>
      )}
    </PageHeader>
  )
})

function Dock({ children, onHeight }: { children: ReactNode; onHeight: (height: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => onHeight(el.offsetHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [onHeight])
  return <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col [&_[data-bubble]]:pointer-events-auto" data-dock ref={box}>{children}</div>
}

const SAMPLE_TURNS = [
  { prompt: "can you check why the staging build failed?", reply: "the typecheck caught a missing field on the account payload after the schema update. i patched the decoder and re-ran the check — everything passes now." },
  { prompt: "nice, go ahead and open the PR with screenshots", reply: "pushed the branch and opened the PR with desktop and phone screenshots attached. CI is running now and i will check back once it is green." },
  { prompt: "can we also trim the extra padding on mobile?", reply: "trimmed the header spacing on narrow screens and verified it at phone width in both light and dark themes." },
]

function TurnSkeletons({ count }: { count: number }) {
  return (
    <Skullet label="Loading conversation…" loading>
      <div className="flex flex-col gap-6">
        {SAMPLE_TURNS.slice(0, count).map(turn => (
          <div className="flex flex-col gap-6" key={turn.prompt}>
            <Message from="user"><MessageContent>{turn.prompt}</MessageContent></Message>
            <Message from="assistant"><MessageContent><p className="leading-relaxed">{turn.reply}</p></MessageContent></Message>
          </div>
        ))}
      </div>
    </Skullet>
  )
}

const OlderTurns = memo(function OlderTurns({ start, loadOlder }: { start: number; loadOlder: () => void }) {
  const { scrollRef } = useStickToBottomContext()
  const top = useRef<HTMLDivElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const fromBottom = useRef(0)
  const shownStart = useRef<number | null>(null)

  useLayoutEffect(() => {
    const root = scrollRef.current ?? top.current?.parentElement?.parentElement
    if (!root) return
    if (shownStart.current === null) root.scrollTop = root.scrollHeight
    else if (start < shownStart.current) root.scrollTop = root.scrollHeight - fromBottom.current
    shownStart.current = start
  }, [scrollRef, start])

  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    const track = () => { fromBottom.current = root.scrollHeight - root.scrollTop }
    track()
    root.addEventListener("scroll", track, { passive: true })
    return () => root.removeEventListener("scroll", track)
  }, [scrollRef])

  useEffect(() => {
    const root = scrollRef.current, target = sentinel.current
    if (!root || !target) return
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadOlder(), { root, rootMargin: "800px 0px 0px 0px" })
    observer.observe(target)
    return () => observer.disconnect()
  }, [scrollRef, start, loadOlder])

  return <div className="-mb-6" ref={top}>{start > 0 && <div className="pb-6" ref={sentinel}><TurnSkeletons count={2} /></div>}</div>
})

const KeepBottom = memo(function KeepBottom({ dock }: { dock: number }) {
  const { scrollRef, contentRef, isAtBottom } = useStickToBottomContext()
  const following = useRef(isAtBottom)
  following.current = isAtBottom
  useLayoutEffect(() => { if (scrollRef.current && following.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight }, [dock, scrollRef])
  useEffect(() => {
    const root = scrollRef.current, content = contentRef.current
    if (!root || !content) return
    let height = root.clientHeight, width = content.clientWidth
    const observer = new ResizeObserver(() => {
      const moved = root.clientHeight !== height || content.clientWidth !== width
      height = root.clientHeight; width = content.clientWidth
      if (moved && following.current) root.scrollTop = root.scrollHeight
    })
    observer.observe(root); observer.observe(content)
    return () => observer.disconnect()
  }, [scrollRef, contentRef])
  return null
})

const partOfDay = (hour: number) => (hour < 5 ? "evening" : hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening")
const NO_NOTES: never[] = []

function NewChat({ portal }: { portal: Portal }) {
  const name = portal.me?.name
  return (
    <div className="flex min-h-0 flex-1 flex-col md:justify-center md:pb-[16vh]">
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center md:flex-none md:pb-7">
        <h2 className="font-serif text-[2.5rem] leading-[1.1] tracking-[-0.01em] md:text-[2.875rem]">
          good <em className="text-primary">{partOfDay(new Date().getHours())}</em>{name && `, ${name}`}
        </h2>
        {portal.error && <p className="text-destructive text-sm">{portal.error}</p>}
      </div>
      <Composer command={portal.command} commands={portal.commands} draftKey="draft:new" inChat={false} placeholder="what are we working on?" running={false} send={portal.send} setError={portal.setError} stop={portal.stop} />
    </div>
  )
}

function ReadOnlyChat({ portal, source, find }: { portal: Portal; source: string; find?: ReactNode }) {
  const c = portal.current!
  const renderer = useMarkdown()
  const markdownError = useMarkdownError()
  const loading = c.loading || (!renderer && !markdownError)
  const name = sourceName(source)
  return (
    <>
      <PageHeader back={() => navigate("#/elsewhere")} title={<>{c.title || "untitled"}<span className="ml-2 font-normal text-muted-foreground text-xs">{name}</span></>} />
      {find}
      <Conversation className="min-h-0 flex-1" initial="instant" key={`${c.session}:${loading}`}>
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6" scrollClassName="overflow-y-auto">
          {loading ? <TurnSkeletons count={3} /> : (
            <>
              <OlderTurns loadOlder={portal.loadOlder} start={c.start} />
              <KeepBottom dock={0} />
              <Transcript live={null} messages={c.messages} notes={NO_NOTES} quiet={false} running={portal.outside.running.includes(c.session)} session={c.session} />
            </>
          )}
          {portal.error && <p className="text-destructive text-sm">{portal.error}</p>}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>
      <div className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <p className="rounded-3xl border bg-card px-4 py-3 text-center text-muted-foreground text-sm">Read-only, from {name}</p>
      </div>
    </>
  )
}

export function Chat({ portal }: { portal: Portal }) {
  const source = portal.current?.source
  const root = useRef<HTMLDivElement>(null)
  const markdownError = useMarkdownError()
  const banner = (
    <>
      {Boolean(markdownError) && <p className="border-b px-4 py-2 text-sm text-muted-foreground" role="alert">Formatting couldn’t load. <button className="underline" onClick={() => void retryMarkdown().catch(() => {})} type="button">Try again</button></p>}
      {portal.current && <ChatFind key={portal.current.session} root={root} session={portal.current.session} />}
    </>
  )
  if (portal.route.view === "chat" && portal.current?.session !== portal.route.session) return <><PageHeader title="Chat" /><div className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-hidden p-4"><TurnSkeletons count={3} /></div><ComposerPlaceholder /></>
  if (portal.route.view === "chat" && portal.current?.loadError) return <><PageHeader title={portal.current.title || "Chat"} /><div className="mx-auto w-full max-w-3xl p-4 text-sm" role="alert">{portal.current.loadError} <button className="underline" onClick={() => void portal.refresh(portal.current!.session)} type="button">Retry</button></div></>
  return <div className="flex min-h-0 flex-1 flex-col" ref={root}>{source && source !== "portal" ? <ReadOnlyChat find={banner} portal={portal} source={source} /> : <PortalChat find={banner} portal={portal} />}</div>
}

function PortalChat({ portal, find }: { portal: Portal; find?: ReactNode }) {
  const c = portal.current
  const presence = usePresence()
  const renderer = useMarkdown()
  const markdownError = useMarkdownError()
  const loading = !c || c.loading || (!renderer && !markdownError)
  const draftKey = c ? `draft:${c.session}` : ""
  const { updateGroup, prefetch, command, commands, send, stop, setError, resend } = portal
  const composerControls = useMemo(() => ({ command, commands, send, stop, setError }), [command, commands, send, stop, setError])
  const setLead = useMemo(() => (groupId: string, lead_session: string | null) => updateGroup(groupId, { lead_session }), [updateGroup])
  const session = c?.session, start = c?.start ?? 0
  const notes = useMemo(() => portal.notes.filter(n => n.session === session && n.at >= start).map(n => ({ ...n, at: n.at - start })), [portal.notes, session, start])
  const sessionOutbox = useMemo(() => (session ? portal.outbox.filter(item => item.session === session) : []), [portal.outbox, session])
  const shownMessages = useMemo(() => (c ? mergeHistoryWithSent(c.messages, sessionOutbox) : []), [c, sessionOutbox])
  const pending = useMemo(() => pendingMessages(c?.queued, sessionOutbox), [c?.queued, sessionOutbox])
  const retryMessage = useMemo(() => (session ? (clientId: string) => resend(session, clientId) : undefined), [resend, session])
  const [dock, setDock] = useState(0)
  const secret = c?.requests.find(r => r.method === "secret")
  const offline = !portal.connected && <p className="border-b bg-muted px-4 py-2 text-muted-foreground text-xs">nako is offline. messages will work again once it reconnects.</p>
  const row = c ? portal.sessions.find(s => s.id === c.session) : undefined
  const group = row?.group ?? null
  const groupSync = useMemo(() => (
    group
      ? portal.sessions.filter(s => s.group?.id === group.id).map(s => `${s.id}:${s.status ?? ""}:${s.group_status ?? ""}:${s.finished ? 1 : 0}:${s.title}:${s.group?.lead_session ?? ""}`).join("|")
      : ""
  ), [portal.sessions, group])
  const groupOverview = useGroupOverview(group?.id ?? null, groupSync)
  const leadSession = groupOverview.data?.lead_session ?? group?.lead_session ?? null

  if (!c) return <><PageHeader title="New chat" />{offline}<NewChat portal={portal} /></>
  return (
    <>
      <ChatHeader environments={Boolean(portal.me?.environments)} group={group} leadSession={leadSession} prefetch={prefetch} prs={Boolean(portal.me?.prs)} running={c.running} session={c.session} title={c.title || row?.title || "chat"} />
      {offline}
      {find}
      <Conversation className="min-h-0 flex-1" initial="instant" key={`${c.session}:${loading}`}>
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6" scrollClassName="overflow-y-auto">
          {loading ? <TurnSkeletons count={3} /> : (
            <>
              <OlderTurns loadOlder={portal.loadOlder} start={c.start} />
              <KeepBottom dock={dock} />
              <Transcript live={portal.live} messages={shownMessages} notes={notes} onRetry={retryMessage} pending={pending} quiet={presence} running={c.running} session={c.session} />
            </>
          )}
          <Requests answer={portal.answer} requests={c.requests} />
          {portal.error && <p className="text-destructive text-sm">{portal.error}</p>}
          <div aria-hidden className="-mt-6 shrink-0" style={{ height: dock }} />
        </ConversationContent>
        <ConversationScrollButton style={{ bottom: dock + 16 }} />
        {!loading && (
          <Dock onHeight={setDock}>
            {presence && !c.requests.length && (
              <Presence bare={inBubble} key={c.session} live={portal.live} outcome={row?.status} running={c.running} signOff={portal.signOff?.session === c.session ? portal.signOff.text : ""} />
            )}
          </Dock>
        )}
      </Conversation>
      {c.loading && !row ? <ComposerPlaceholder /> : !inBubble && group && !c.loading && !secret ? (
        <GroupComposerDock composer={composerControls} data={groupOverview.data} draftKey={draftKey} group={group} key={`dock:${c.session}`} onReload={groupOverview.reload} onSetLead={setLead} prefetch={prefetch} running={c.running} session={c.session} />
      ) : (
        <SecretDock answer={portal.answer} key={c.session} request={secret}>
          <Composer {...composerControls} draftKey={draftKey} inChat running={c.running} session={c.session} />
        </SecretDock>
      )}
    </>
  )
}
