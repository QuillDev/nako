// Jump to a section of the open doc: a button in the docs header that opens a searchable list of its headings.
import { CheckIcon, ListIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"
import type { DocHeading } from "@/lib/docs"

export function SectionJump({
  headings,
  activeAnchor,
  onSelectHeading,
}: {
  headings: DocHeading[]
  activeAnchor: string | null
  onSelectHeading: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (headings.length === 0) return null
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <Button
        aria-label="Jump to section"
        className="text-muted-foreground"
        onClick={() => setOpen(true)}
        size="icon"
        title="Jump to section"
        variant="ghost"
      >
        <ListIcon className="size-4" />
      </Button>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content className="fixed top-[14vh] left-1/2 z-50 w-[min(380px,calc(100vw-1.5rem))] -translate-x-1/2 overflow-hidden rounded-xl border bg-card shadow-2xl outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95">
          <DialogTitle className="sr-only">Jump to section</DialogTitle>
          <DialogDescription className="sr-only">Pick a section of this doc</DialogDescription>
          <Command
            className="bg-transparent **:data-[slot=command-input-wrapper]:h-8 **:data-[slot=command-input-wrapper]:px-2 **:data-[slot=command-input]:h-8 **:data-[slot=command-input]:py-0 **:data-[slot=command-item]:py-1"
            defaultValue={activeAnchor ?? undefined}
            loop
          >
            <CommandInput placeholder="Jump to section" />
            <CommandList className="max-h-[min(20rem,55vh)]">
              <CommandEmpty>No sections match</CommandEmpty>
              {headings.map((h) => (
                <CommandItem
                  key={h.id}
                  keywords={[h.text]}
                  onSelect={() => {
                    setOpen(false)
                    onSelectHeading(h.id)
                  }}
                  value={h.id}
                >
                  <span className="min-w-0 flex-1 truncate">{h.text}</span>
                  {h.id === activeAnchor && <CheckIcon className="text-muted-foreground" />}
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  )
}
