import { useEffect, useState } from "react"
import { Skullet } from "@/components/ui/skeleton"
import { api, ApiError } from "@/lib/api"
import { Row } from "./settings"
import { modelChoice, ModelPicker, type ModelChoice } from "./model-picker"

const SAMPLE_JUDGE: ModelChoice = { provider: "", model: "", providers: [{ provider: "anthropic", label: "Anthropic", models: ["claude-haiku-5-5"] }] }

// The preset that decides whether Nako acts on a Drive comment. Unset, it runs on the home thread's model.
export function CommentJudgeSettings({ onError }: { onError: (message: string) => void }) {
  const [state, setState] = useState<ModelChoice | null | false>(null)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const raw = await api<unknown>("/api/comment-judge")
        if (active) setState(modelChoice.parse(raw))
      } catch (e) {
        if (!active) return
        setState(false)
        if (!(e instanceof ApiError && e.status === 404)) onError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => { active = false }
  }, [onError])
  if (state === false) return null
  const save = async (body: object) => setState(modelChoice.parse(await api<unknown>("/api/comment-judge", { method: "POST", body })))
  return (
    <Skullet data={state} id="settings-comment-judge" label="Loading comment judge…" sample={SAMPLE_JUDGE}>
      {data => (
        <Row label="Comment judge">
          <div className="flex min-w-0 justify-end">
            <ModelPicker label="Comment judge" named resettable unset="home thread's model" onPick={save} value={{ ...data, overridden: Boolean(data.presetId) }} />
          </div>
        </Row>
      )}
    </Skullet>
  )
}
