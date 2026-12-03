import { GitPullRequestIcon } from "lucide-react"
import { Chip } from "@/components/ui/chip"

// `https://github.com/<owner>/<repo>/pull/<n>`, with an optional trailing path, query or anchor.
export const PR_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]]*)?/g

/** The PR a link points at, or null when it isn't a GitHub pull request. */
export function prOf(href: string | undefined) {
  if (!href) return null
  const match = new RegExp(PR_URL.source).exec(href)
  return match && match.index === 0 ? { repo: match[1], number: Number(match[2]) } : null
}

export function PrChip({ repo, number }: { repo: string; number: number }) {
  return (
    <a
      className="no-underline"
      data-pr-chip={`${repo}#${number}`}
      href={`https://github.com/${repo}/pull/${number}`}
      rel="noreferrer"
      target="_blank"
      title={`${repo}#${number}`}
    >
      <Chip className="max-w-[22rem] hover:bg-foreground/15" icon={<GitPullRequestIcon className="size-3.5 shrink-0 text-muted-foreground" />}>
        {repo.split("/").at(-1)}#{number}
      </Chip>
    </a>
  )
}
