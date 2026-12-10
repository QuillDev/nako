import { ChevronRightIcon, XIcon } from "lucide-react"
import { useId, useState } from "react"
import { Badge, Button, Input, Modal, SearchableDropdown, Switch, Textarea } from "nakomponents"
import { Skullet } from "@/components/ui/skeleton"
import { useModelPresets } from "@/lib/model-presets"
import { type FieldValue, type Module, type ModuleField, setModule, useModules } from "@/lib/modules"
import { useSecrets } from "@/lib/secrets"
import { cn } from "@/lib/utils"
import { Row } from "./settings"

const SAMPLE: Module[] = [{ name: "sample", title: "Pull request reviews", enabled: true, error: null, fields: [], settings: {} }]

function ListField({ id, label, value, onChange }: { id: string; label: string; value: string[]; onChange: (value: string[]) => void }) {
  const [typed, setTyped] = useState("")
  const add = () => {
    const names = typed.split(/[\s,]+/).filter(Boolean)
    if (names.length) onChange([...new Set([...value, ...names])])
    setTyped("")
  }
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-input px-2 py-1 dark:bg-input/30">
      {value.map(name => (
        <Badge className="max-w-full gap-1 pr-1" key={name} variant="secondary">
          <span className="truncate">{name}</span>
          <button aria-label={`Remove ${name} from ${label}`} className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => onChange(value.filter(other => other !== name))} type="button">
            <XIcon className="size-3" />
          </button>
        </Badge>
      ))}
      <input
        autoCapitalize="off"
        className="h-6 min-w-20 flex-1 bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground md:text-sm"
        id={id}
        onBlur={add}
        onChange={e => setTyped(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Backspace" && !typed) onChange(value.slice(0, -1))
          if (e.key !== "Enter" && e.key !== ",") return
          e.preventDefault()
          add()
        }}
        placeholder={value.length ? "" : "Add…"}
        spellCheck={false}
        value={typed}
      />
    </div>
  )
}

type FieldProps = { field: ModuleField; value: FieldValue | null; onChange: (value: FieldValue) => void }

function PickField({ field: { label, kind }, value, onChange }: FieldProps) {
  const secrets = useSecrets()
  const presets = useModelPresets()
  const options = kind === "secret" ? (secrets || []).map(s => ({ value: s.name, label: s.name })) : presets.map(p => ({ value: p.id, label: p.name }))
  return (
    <Row label={label}>
      <SearchableDropdown align="end" className="w-52 min-w-0" label={label} onPick={onChange} options={options} value={String(value ?? "")} />
    </Row>
  )
}

function NumberField({ field: { label }, value, onChange }: FieldProps) {
  const id = useId()
  return (
    <Row label={<label htmlFor={id}>{label}</label>}>
      <Input className="w-24 text-right" id={id} inputMode="numeric" onChange={e => onChange(Number(e.target.value.replace(/\D/g, "")))} value={value === null ? "" : String(value)} />
    </Row>
  )
}

function TextField({ field: { label, kind }, value, onChange }: FieldProps) {
  const id = useId()
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <label htmlFor={id}>{label}</label>
      {kind === "list" && <ListField id={id} label={label} onChange={onChange} value={Array.isArray(value) ? value : []} />}
      {kind === "longtext" && <Textarea className="max-h-72" id={id} onChange={e => onChange(e.target.value)} value={String(value ?? "")} />}
      {kind === "text" && <Input autoCapitalize="off" id={id} onChange={e => onChange(e.target.value)} spellCheck={false} value={String(value ?? "")} />}
    </div>
  )
}

function Field(props: FieldProps) {
  const { field: { label, kind }, value, onChange } = props
  if (kind === "switch") return <Row label={label}><Switch checked={value === true} label={label} onCheckedChange={onChange} /></Row>
  if (kind === "number") return <NumberField {...props} />
  if (kind === "secret" || kind === "preset") return <PickField {...props} />
  return <TextField {...props} />
}

/** A module's settings. `turnOn` opens them because it can't be turned on yet, so saving also turns it on. */
function ModulePanel({ module, turnOn, onClose }: { module: Module; turnOn: boolean; onClose: () => void }) {
  const [settings, setSettings] = useState(module.settings)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    setError("")
    try {
      const set = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null))
      await setModule(module.name, turnOn ? { enabled: true, settings: set } : { settings: set })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  return (
    <Modal
      footer={(
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
          <p className="min-w-0 flex-1 text-destructive text-sm empty:hidden sm:empty:block" role="alert">{error}</p>
          <Button disabled={busy} onClick={() => void save()}>{turnOn ? "Turn on" : "Save"}</Button>
        </div>
      )}
      onOpenChange={open => !open && onClose()}
      open
      title={module.title}
    >
      <div className="flex flex-col gap-4">
        {module.fields.map(field => (
          <Field field={field} key={field.key} onChange={value => setSettings(old => ({ ...old, [field.key]: value }))} value={settings[field.key] ?? null} />
        ))}
      </div>
    </Modal>
  )
}

/** Settings > Modules: what this profile has turned on, and each module's settings. */
export function ModulesSettings({ onError }: { onError: (message: string) => void }) {
  const modules = useModules()
  const [open, setOpen] = useState<{ name: string; turnOn: boolean } | null>(null)
  if (modules === false) return <p className="text-muted-foreground text-sm">Unavailable on this portal.</p>
  const current = modules?.find(m => m.name === open?.name)
  const toggle = async (module: Module, enabled: boolean) => {
    onError("")
    try {
      await setModule(module.name, { enabled })
    } catch (e) {
      if (enabled) setOpen({ name: module.name, turnOn: true })
      else onError(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <>
      <Skullet data={modules} id="settings-modules" label="Loading modules…" sample={SAMPLE}>
        {rows => (
          <div className="flex flex-col">
            {rows.map(m => {
              const edit = () => setOpen({ name: m.name, turnOn: false })
              return (
                <div className="-mx-2 flex items-center gap-3 rounded-md px-2 hover:bg-accent" key={m.name}>
                  <button className="flex min-h-10 min-w-0 flex-1 flex-col justify-center py-2 text-left outline-none" onClick={edit} type="button">
                    <span className={cn("truncate text-sm", !m.enabled && "opacity-55")}>{m.title}</span>
                    {m.error && <span className="text-destructive text-xs">{m.error}</span>}
                  </button>
                  <Switch checked={m.enabled} label={`Use ${m.title}`} onCheckedChange={on => void toggle(m, on)} />
                  <button aria-label={`${m.title} settings`} className="py-2 outline-none" onClick={edit} tabIndex={-1} type="button">
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </Skullet>
      {open && current && <ModulePanel key={open.name} module={current} onClose={() => setOpen(null)} turnOn={open.turnOn} />}
    </>
  )
}
