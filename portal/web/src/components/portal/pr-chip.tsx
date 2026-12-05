import { GitPullRequestIcon } from "lucide-react"
import { Chip } from "@/components/ui/chip"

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
