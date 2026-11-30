// A GitHub pull request named in a message, as a chip: its icon in the PR's status color, the
// number and title. Title and status come from the PR tracker's snapshot, which the sidebar keeps
// loaded when the tracker is on; a PR it doesn't know still shows as `repo#123` and opens on GitHub.
import { GitMergeIcon, GitPullRequestIcon } from "lucide-react"
import { Chip } from "@/components/ui/chip"
import { PR_TEXT, shortRepo, usePrs } from "@/lib/prs"
import { cn } from "@/lib/utils"

// `https://github.com/<owner>/<repo>/pull/<n>`, with an optional trailing path, query or anchor.
export const PR_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]]*)?/g

/** The PR a link points at, or null when it isn't a GitHub pull request. */
export function prOf(href: string | undefined) {
  if (!href) return null
  const match = new RegExp(PR_URL.source).exec(href)
  return match && match.index === 0 ? { repo: match[1], number: Number(match[2]) } : null
}

export function PrChip({ repo, number }: { repo: string; number: number }) {
  const { data } = usePrs(false)
  const pr = data?.prs.find(p => p.repo.toLowerCase() === repo.toLowerCase() && p.number === number)
  const Icon = pr?.status === "merged" ? GitMergeIcon : GitPullRequestIcon
  return (
    <a
      className="no-underline"
      data-pr-chip={`${repo}#${number}`}
      href={pr?.url || `https://github.com/${repo}/pull/${number}`}
      rel="noreferrer"
      target="_blank"
      title={pr ? `${repo}#${number} · ${pr.status_label}` : `${repo}#${number}`}
    >
      <Chip className="max-w-[22rem] hover:bg-foreground/15" icon={<Icon className={cn("size-3.5 shrink-0", pr ? PR_TEXT[pr.status] : "text-muted-foreground")} />}>
        {pr ? `#${number} ${pr.title}` : `${shortRepo(repo)}#${number}`}
      </Chip>
    </a>
  )
}
