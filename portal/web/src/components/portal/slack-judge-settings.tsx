import { Input } from "nakomponents"
import { useEffect, useState } from "react"
import { Skullet } from "@/components/ui/skeleton"
import { api, ApiError } from "@/lib/api"
import { d, type Infer } from "@/lib/decode"
import { Row } from "./settings"
import { modelChoice, ModelPicker, type ModelChoice } from "./model-picker"

// An agent older than this page sends no names.
const slackNames = d.object({ names: d.array(d.string()).optional() })
type SlackJudge = ModelChoice & Infer<typeof slackNames>
const readJudge = (raw: unknown): SlackJudge => ({ ...modelChoice.parse(raw), ...slackNames.parse(raw) })

const SAMPLE_JUDGE: SlackJudge = { provider: "", model: "", providers: [{ provider: "anthropic", label: "Anthropic", models: ["claude-haiku-5-5"] }], names: ["nako"] }

// The preset that decides whether Nako answers a Slack message (unset, each chat's own model), and the names that reach it.
export function SlackJudgeSettings({ onError }: { onError: (message: string) => void }) {
  const [state, setState] = useState<SlackJudge | null | false>(null)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const raw = await api<unknown>("/api/slack-judge")
        if (active) setState(readJudge(raw))
      } catch (e) {
        if (!active) return
        setState(false)
        if (!(e instanceof ApiError && e.status === 404)) onError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => { active = false }
  }, [onError])
  if (state === false) return null
  const save = async (body: object) => setState(readJudge(await api<unknown>("/api/slack-judge", { method: "POST", body })))
  const saveNames = (value: string) => {
    const names = value.split(",").map(name => name.trim()).filter(Boolean)
    if (state && names.join(", ") !== state.names?.join(", ")) save({ names }).catch(e => onError(e instanceof Error ? e.message : String(e)))
  }
  return (
    <Skullet data={state} id="settings-slack-judge" label="Loading Slack judge…" sample={SAMPLE_JUDGE}>
      {data => (
        <div className="flex flex-col gap-2">
          <Row label="Slack judge">
            <div className="flex min-w-0 justify-end">
              <ModelPicker label="Slack judge" named resettable unset="chat's model" onPick={save} value={{ ...data, overridden: Boolean(data.presetId) }} />
            </div>
          </Row>
          {data.names && (
            <Row label="Slack names">
              <Input
                aria-label="Slack names"
                autoCapitalize="off"
                className="h-8 w-40 rounded-full"
                defaultValue={data.names.join(", ")}
                key={data.names.join(", ")}
                onBlur={e => saveNames(e.currentTarget.value)}
                onKeyDown={e => e.key === "Enter" && e.currentTarget.blur()}
                spellCheck={false}
              />
            </Row>
          )}
        </div>
      )}
    </Skullet>
  )
}
