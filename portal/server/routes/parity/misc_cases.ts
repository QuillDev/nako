const model = "/api/model", signoff = "/api/signoff", prs = "/api/prs", load = "/api/machine-load";
const speak = "/api/voice/speak", options = "/api/voice/providers/example/options";
export const session = "chat-1";
const meta = `/api/sessions/${session}/meta`;
const get = (path: string, encoding?: string) => ({ method: "GET", path, encoding });
const head = (path: string, encoding?: string) => ({ method: "HEAD", path, encoding });
const post = (path: string, body: string) => ({ method: "POST", path, body });
type Step = { method: string; path: string; body?: string; encoding?: string; signedOut?: boolean; elsewhere?: boolean; stat?: string };
type Case = { name: string; disabled?: boolean; offline?: boolean; noVoice?: boolean; badKey?: boolean; noKey?: boolean; requests: Step[] };
export const miscCases: Case[] = [
  { name: "profile model reads back the write with its cached catalog", requests: [get(model), post(model, '{"provider":"big","model":"large","effort":"high"}'), head(model), post(model, '{}'), post(model, '{'), post(model, '[]'), get(model)] },
  { name: "missing model-controls still reads the catalog before returning 404", disabled: true, requests: [post(model, '{'), get(model)] },
  { name: "sign-off toggles persist even when the new model is refused", requests: [get(signoff), post(signoff, '{"on":false,"provider":"big","model":"large"}'), get(signoff), post(signoff, '{"on":[],"provider":"fast","model":"small"}'), post(signoff, '{"on":"false","model":false}'), head(signoff), post(signoff, 'null'), post(signoff, '["on"]'), post(signoff, '{')] },
  { name: "PR refresh and passive flags, first query value, and compression", requests: [get(prs + '?refresh=true'), get(prs + '?refresh=0&refresh=1&passive=yes'), get(prs + '?refresh=TRUE&passive=true', 'gzip'), get(prs + '?passive=1', 'gzip, deflate;q=0'), get(prs, 'identity'), head(prs, 'gzip'), get(prs + '?refresh=yes&passive=1'), get(prs + '?refresh=1')] },
  { name: "machine counters advance and absent or invalid data stay distinct", requests: [get(load), { ...get(load), stat: "cpu  120 0 40 920 0 0 0 0\n" }, head(load), { ...get(load), stat: "not a cpu line\n" }] },
  { name: "disabled tracker and Linux counters aren't exposed", disabled: true, requests: [get(prs, "gzip"), head(prs), get(load), head(load)] },
  { name: "voice gets options and makes one clip per text, including Python's string coercion", requests: [get(options), head(options), post(speak, '{"text":"Hey"}'), post(speak, '{"text":"Hey"}'), post(speak, '{"text":17}'), post(speak, '{"text":false}'), post(speak, '[]'), get('/api/voice/providers/missing/options')] },
  { name: "voice distinguishes absent provider, key, disconnected agent and provider rejection", noVoice: true, requests: [post(speak, '{"text":"Hey"}'), get(options)] },
  { name: "voice refuses without a key", noKey: true, requests: [get(options), post(speak, '{"text":"Hey"}')] },
  { name: "voice reports the provider's authentication refusal", badKey: true, requests: [get(options), post(speak, '{"text":"Hey"}')] },
  { name: "voice and thread metadata need a connected hub", offline: true, requests: [get(options), post(speak, '{"text":"Hey"}'), post(meta, '{}'), post(meta, '[]'), get(model), get(signoff)] },
  { name: "public thread metadata persists partial edits and broadcasts accepted changes", requests: [post(meta, '{"task_state":"waiting","summary":"  check   logs ","links":[],"ignored":true}'), post(meta, '{"summary":"Done"}'), post(meta, '{}'), post(meta, '[]'), post(meta, '{"task_state":"unknown"}'), post('/api/sessions/missing/meta', '{}'), post('/api/sessions/bad%20id/meta', '{}')] },
  { name: "no route does work without login or before the write origin guard", requests: [get(model), get(signoff), get(prs), get(load), get(options), post(model, '{"effort":"high"}'), post(signoff, '{"on":false}'), post(speak, '{"text":"Hey"}'), post(meta, '{"summary":"hidden"}')].flatMap(step => step.method === "GET" ? [{ ...step, signedOut: true }] : [{ ...step, signedOut: true }, { ...step, elsewhere: true }]) },
];
