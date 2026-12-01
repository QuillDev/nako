"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

import { Button, Textarea } from "nakomponents"

function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        "group/input-group relative flex w-full items-center rounded-md border border-input has-[:focus-visible]:border-foreground/40 shadow-xs transition-[color,box-shadow] outline-none dark:bg-input/30",
        "h-9 min-w-0 has-[>textarea]:h-auto",

        // Error state.
        "has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:ring-destructive/20 dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40",

        className
      )}
      {...props}
    />
  )
}

/** The two button rails of the composer. Their alignment is also used to measure the model picker. */
function InputGroupAddon({ className, align, ...props }: React.ComponentProps<"div"> & { align: "inline-start" | "inline-end" }) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(
        "flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-sm font-medium text-muted-foreground select-none group-data-[disabled=true]/input-group:opacity-50 [&>svg:not([class*='size-'])]:size-4",
        align === "inline-start" ? "order-first pl-3 has-[>button]:ml-[-0.45rem]" : "order-last pr-3 has-[>button]:mr-[-0.45rem]",
        className,
      )}
      {...props}
    />
  )
}

function InputGroupButton({ className, type = "button", variant = "ghost", ...props }: React.ComponentProps<typeof Button>) {
  return <Button type={type} variant={variant} data-size="icon-sm"
    className={cn("flex size-8 items-center gap-2 rounded-full p-0 text-sm shadow-none has-[>svg]:p-0", className)} {...props} />
}

function InputGroupTextarea({
  className,
  ...props
}: React.ComponentProps<"textarea">) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        "flex-1 resize-none rounded-none border-0 bg-transparent py-3 shadow-none dark:bg-transparent",
        className
      )}
      {...props}
    />
  )
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
}
