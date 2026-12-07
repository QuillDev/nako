import { useEffect, useState } from "react"
import { Skullet } from "@/components/ui/skeleton"
import { Switch } from "nakomponents"
import { api } from "@/lib/api"
import { Row } from "./settings"
import { d, type Infer } from "@/lib/decode"

const signOff = d.object({ on: d.boolean() })
type SignOff = Infer<typeof signOff>

const SAMPLE_SIGNOFF: SignOff = { on: true }

export function SignOffSettings({ onError }: { onError: (message: string) => void }) {
  const [state, setState] = useState<SignOff | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    api<unknown>("/api/signoff").then(raw => { if (active) setState(signOff.parse(raw)) }).catch(e => {
      if (active) { setFailed(true); onError(e instanceof Error ? e.message : String(e)) }
    })
    return () => { active = false }
  }, [onError])
  const save = async (body: Partial<SignOff>) => setState(signOff.parse(await api<unknown>("/api/signoff", { method: "POST", body })))
  if (!state && failed) return null
  return (
    <Skullet data={state} id="settings-signoff" label="Loading sign-off settings…" sample={SAMPLE_SIGNOFF}>
      {data => (
        <div className="flex flex-col gap-2">
          <Row label="Sign-off line">
            <Switch checked={data.on} label="Sign-off line" onCheckedChange={on => void save({ on }).catch(e => onError(e instanceof Error ? e.message : String(e)))} />
          </Row>
        </div>
      )}
    </Skullet>
  )
}
