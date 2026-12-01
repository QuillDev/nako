/** The same credential names drive the loader and the keys shown, saved and removed in Portal. */
type Settings = {
  description: string;
  signup_url: string;
  kind: "key" | "signin" | "cli";
  command: string;
  env_vars: string[];
};

const key = (description: string, signup_url: string, ...env_vars: string[]): Settings =>
  ({ description, signup_url, env_vars, kind: "key", command: "" });
const login = (description: string, signup_url: string, command: string, kind: "signin" | "cli" = "signin"): Settings =>
  ({ description, signup_url, command, kind, env_vars: [] });

const providers: Record<string, Settings> = {
  "claude-subscription": login("Claude Max / Pro subscription OAuth credentials", "https://claude.ai", "claude login"),
  anthropic: key("Anthropic Messages API", "https://console.anthropic.com", "ANTHROPIC_API_KEY"),
  "openai-codex": login("ChatGPT / Codex subscription OAuth", "https://chatgpt.com", "codex login"),
  openai: key("OpenAI Responses API", "https://platform.openai.com/api-keys", "OPENAI_API_KEY"),
  openrouter: key("OpenRouter unified model gateway", "https://openrouter.ai/keys", "OPENROUTER_API_KEY"),
  gemini: key("Google Gemini API", "https://aistudio.google.com/apikey", "GEMINI_API_KEY", "GOOGLE_API_KEY"),
  antigravity: login("Google Antigravity CLI (agy)", "https://antigravity.google", "agy", "cli"),
};

export const providerSettings = (id: string): Settings | undefined => Object.hasOwn(providers, id) ? providers[id] : undefined;
