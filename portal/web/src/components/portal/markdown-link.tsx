// Links in replies. A link to another chat (an `@session:` reference, or a pasted address of a chat
// on this portal) opens it here in the app: a plain same-page link with no new window, so the web app, the desktop shell and the
// Android shell all just switch chats. Every other link renders as Streamdown draws it.
import { createContext, useContext, type ComponentProps } from "react"
import { loadedMarkdown } from "@/lib/markdown"
import { Chip } from "@/components/ui/chip"
import { CHAT_HREF, GROUP_HREF, shortId, useChatTitle, useGroupRef } from "@/lib/session-refs"
import type { GroupColor } from "@/lib/types"
import { GROUP_HEX } from "./groups"
import { PrChip } from "./pr-chip"
import { prOf, validPr, type PrRepos } from "@/lib/pr-refs"

type LinkProps = ComponentProps<"a"> & { node?: unknown }

function ChatLink({ session, children }: { session: string; children: React.ReactNode }) {
  const title = useChatTitle(session)
  return (
    <a className="wrap-anywhere text-primary font-medium underline" data-chat-link={session} href={`${CHAT_HREF}${session}`}>
      {title || children}
    </a>
  )
}

/** A tagged group, as its colored chip with the group's name. */
export function GroupMention({ id }: { id: string }) {
  const group = useGroupRef(id)
  const color = group ? GROUP_HEX[group.color as GroupColor] : undefined
  return (
    <Chip color={color ?? ""} data-group-mention={id}>
      {group?.name || shortId(id)}
    </Chip>
  )
}

/** The chat a link opens, when it's a chat on this portal (`#/c/<id>`, or the full address of one). */
function chatOf(href: string | undefined) {
  if (!href) return null
  const local = href.startsWith(CHAT_HREF) ? href : href.startsWith(`${location.origin}/`) ? new URL(href).hash : ""
  const match = local.match(/^#\/c\/([\w.-]+)$/)
  return match ? match[1] : null
}

export function MarkdownLink(props: LinkProps) {
  const session = chatOf(props.href)
  if (session) return <ChatLink session={session}>{props.children}</ChatLink>
  if (props.href?.startsWith(GROUP_HREF)) return <GroupMention id={props.href.slice(GROUP_HREF.length)} />
  // A PR link written as its address or number becomes a chip; one with its own words keeps them.
  const pr = prOf(props.href)
  const text = typeof props.children === "string" ? props.children.trim() : ""
  if (pr && (text === props.href || /^(?:[\w.-]+\/[\w.-]+)?#\d+$/.test(text))) return <PrChip number={pr.number} repo={pr.repo} />
  // Streamdown is loaded by the time it renders a link.
  const Default = loadedMarkdown()!.defaultComponents.a as (props: LinkProps) => React.ReactNode
  return <Default {...props} />
}

export const ReplyPrs = createContext<PrRepos | null>(null)

function MarkdownPrRef({ node: _node, "data-pr-ref": ref, ...props }: ComponentProps<"span"> & { node?: unknown; "data-pr-ref"?: string }) {
  const repos = useContext(ReplyPrs)
  if (!ref) return <span {...props} />
  const [qualified, digits] = ref.split("#")
  const number = Number(digits)
  const repo = qualified || repos?.get(number)
  return repo && validPr(repo, number) ? <PrChip repo={repo} number={number} /> : props.children
}

/** Streamdown's `components`, one object so memoized messages keep their props. */
export const markdownComponents = { a: MarkdownLink, span: MarkdownPrRef }
