export type ChangeRequest = { method: string; path: string; body?: string; signedIn?: boolean; origin?: string | null; sensitive?: string };
export type ChangesCase = {
  name: string;
  connected?: boolean;
  answers?: Record<string, unknown>;
  requests: ChangeRequest[];
};

const mcp = "/api/mcp";
const providers = "/api/providers/fictional";
const secret = "/api/secrets/EXAMPLE_TOKEN";
export const post = (path: string, body?: unknown): ChangeRequest => ({ method: "POST", path, body: JSON.stringify(body) });
const get = (path: string): ChangeRequest => ({ method: "GET", path });

export const changesCases: ChangesCase[] = [
  {
    name: "MCP writes normalize inputs and only approved polls notify tabs",
    answers: { mcp_install: { name: "sample" }, mcp_add: { name: "sample" }, mcp_start_signin: { flow_id: "flow" }, mcp_signin: { status: "approved" } },
    requests: [
      post(`${mcp}/catalog/sample/install`, { env: { EXAMPLE: "fixture" } }),
      post(`${mcp}/catalog/sample/install`, { env: [] }),
      post(`${mcp}/servers`, { name: "sample", url: "https://mcp.example.test", extra: [1, 2] }),
      post(`${mcp}/servers/sample/enabled`, { enabled: [] }),
      post(`${mcp}/servers/sample/enabled`, { enabled: "false" }),
      post(`${mcp}/servers/sample/remove`),
      { ...post(`${mcp}/servers/sample/tools`), body: '{"tools": [1.0, true, null, {"x": 1}], "on": [1.0]}' },
      post(`${mcp}/servers/caf%C3%A9%2F%21%27%28%29%2A/signin`),
      post(`${mcp}/signin/flow/cancel`),
      get(`${mcp}/signin/flow`),
    ],
  },
  {
    name: "provider changes, start and successful polls notify tabs",
    answers: { start_provider_signin: { session_id: "flow", user_code: "TEST-CODE" }, provider_signin: { status: "approved", error: null }, account_signin: { status: "done", result: {} }, finish_account_signin: { outcome: "added" } },
    requests: [
      post(`${providers}/key`, { value: "fixture-key" }), post(`${providers}/key`, {}),
      post(`${providers}/remove`), post(`${providers}/signin`), get(`${providers}/signin/flow`),
      get(`${providers}/accounts/signin/attempt`), post(`${providers}/accounts/signin/attempt/code`, { code: "fixture-code" }),
      post(`${providers}/accounts/robin%40example.test/remove`),
    ],
  },
  {
    name: "secret edits check plugin availability before writing and broadcast even removal of an absent name",
    answers: { secrets: [], remove_secret: false },
    requests: [post(secret, { value: "fixture-secret", note: "description" }), post(secret, {}), post(`${secret}/remove`)],
  },
  {
    name: "missing plugin takes precedence over malformed JSON",
    requests: [{ ...post(secret), body: "{" }, post(`${secret}/remove`)],
  },
  {
    name: "MCP validates shape, preserves malformed-body behavior and keeps rejected token out of errors",
    answers: { mcp_install: { raise: "value", message: "Missing REQUIRED_KEY" }, mcp_signin: { status: "pending" } },
    requests: [
      { ...post(`${mcp}/catalog/sample/install`, { env: { OTHER_KEY: "fixture-mcp-private" } }), sensitive: "fixture-mcp-private" },
      post(`${mcp}/catalog/sample/install`, null), post(`${mcp}/servers`, []),
      post(`${mcp}/servers/sample/enabled`, false), post(`${mcp}/servers/sample/tools`, { tools: [], on: null }),
      get(`${mcp}/signin/flow`),
    ],
  },
  {
    name: "provider validation is 400 for edits and 404 for expired polls; errors never return submitted keys or codes",
    answers: {
      set_provider_key: { raise: "value", message: "That provider doesn't take an API key here" },
      start_provider_signin: { raise: "other", message: "Sign-in services unavailable" },
      provider_signin: { raise: "value", message: "That sign-in expired" },
      account_signin: { raise: "value", message: "That sign-in expired" },
      finish_account_signin: { raise: "value", message: "That code didn't work" },
    },
    requests: [
      { ...post(`${providers}/key`, { value: "fixture-private-key" }), sensitive: "fixture-private-key" },
      post(`${providers}/signin`), get(`${providers}/signin/expired`), get(`${providers}/accounts/signin/expired`),
      { ...post(`${providers}/accounts/signin/attempt/code`, { code: "fixture-private-code" }), sensitive: "fixture-private-code" },
      { ...post(`${providers}/accounts/signin/attempt/code`), body: "1.0" },
    ],
  },
  {
    name: "a rejected secret write never returns or logs the value",
    answers: { secrets: [], set_secret: { raise: "value", message: "Secret name is invalid" } },
    requests: [{ ...post(secret, { value: "fixture-private-secret" }), sensitive: "fixture-private-secret" }],
  },
  {
    name: "offline ordering differs for MCP and provider/secret writes",
    connected: false,
    requests: [
      { ...post(`${mcp}/servers`), body: "{" }, post(`${mcp}/servers`, {}),
      { ...post(`${providers}/key`), body: "{" }, { ...post(secret), body: "{" },
      post(`${providers}/signin`), get(`${mcp}/signin/flow`),
    ],
  },
  {
    name: "signed-out and wrong-origin requests cannot change settings",
    requests: [
      ...[post(`${mcp}/servers`, {}), post(`${providers}/key`, {}), post(secret, {}), get(`${mcp}/signin/flow`)]
        .map((step) => ({ ...step, signedIn: false })),
      { ...post(secret, {}), origin: "https://elsewhere.example.test" },
    ],
  },
];
