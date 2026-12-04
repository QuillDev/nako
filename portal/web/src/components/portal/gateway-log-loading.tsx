import { ChevronDownIcon, SearchIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"

export function GatewayRowSkeletons({ count = 6 }: { count?: number }) {
  return Array.from({ length: count }, (_, i) => (
    <li aria-hidden="true" className="flex gap-3 px-2 py-2.5" key={i}>
      <Skeleton className="mt-[3px] size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-5 items-center"><Skeleton className={i % 2 ? "h-3 w-3/5" : "h-3 w-4/5"} /></div>
        <div className="flex h-4 items-center"><Skeleton className="h-2.5 w-2/5" /></div>
      </div>
    </li>
  ))
}

export function GatewayLogLoading() {
  return <div aria-label="Loading gateway log" aria-busy="true" className="flex flex-col gap-3 text-sm">
    <div className="flex h-9 items-center gap-2 rounded-[10px] border border-input px-3 text-muted-foreground"><SearchIcon className="size-4" />Search messages</div>
    <div aria-hidden="true" className="flex flex-wrap gap-2" inert>
      <div className="flex h-8 w-56 items-center justify-between rounded-full border border-input px-3 text-muted-foreground">All platforms<ChevronDownIcon className="size-3.5" /></div>
      <Button className="font-normal" size="sm" variant="outline">All channels<ChevronDownIcon className="size-3" /></Button>
      <div className="flex h-8 w-52 items-center justify-between rounded-full border border-input px-3 text-muted-foreground">Anyone<ChevronDownIcon className="size-3.5" /></div>
      <Button className="font-normal" size="sm" variant="outline">Everything<ChevronDownIcon className="size-3" /></Button>
      <Button className="font-normal" size="sm" variant="outline">To Nako</Button>
    </div>
    <ul className="divide-y"><GatewayRowSkeletons /></ul>
  </div>
}
