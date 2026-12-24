import type { AccountPool } from "./account-pool.ts";
import type { AuthLoader } from "./auth.ts";
import type { FetchLike } from "./http.ts";
import { OpenAIResponsesClient } from "./openai.ts";
import type { CompletionRequest, ProviderClient, StreamEvent } from "./types.ts";

/** ChatGPT subscriptions. With several logins, the pool picks which one answers. */
export class CodexClient implements ProviderClient {
  readonly id = "openai-codex";
  constructor(readonly auth: AuthLoader, readonly pool: AccountPool, readonly options: { fetch?: FetchLike; baseUrl?: string }) {}

  #login(source?: string) {
    return new OpenAIResponsesClient({ ...this.options, id: this.id, codex: true, credentials: {
      get: () => this.auth.resolve(this.id, source), refresh: () => this.auth.refresh(this.id, source),
    } });
  }

  stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const accounts = this.auth.codexCredentials();
    if (accounts.length < 2) return this.#login().stream(req);
    return this.pool.route({
      provider: this.id, label: "ChatGPT", accounts, model: req.model, signal: req.signal,
      key: req.sessionId && `codex_account:${JSON.stringify([this.auth.rootHome, req.sessionId])}`,
      // Paid credits can keep an account going past its limit.
      tryFull: true,
      // Plans differ in which models they include.
      accountError: error => error.status === 400 && /model_not_found|not supported when using Codex/.test(error.body),
    }, account => this.#login(account.source).stream(req));
  }
}
