/** Profile model controls, machine load, and voice generation routes. */
import { isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import type { MachineLoad } from "../machine/machine_load.ts";
import { httpError, json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import type { Voice } from "../voice/voice.ts";
import { connected, type GroupHandlers } from "./groups.ts";

type MiscHub = Pick<Hub, "backend" | "connected" | "models" | "secret">;
export type MiscServices = {
  machineLoad: MachineLoad | null;
  voice: Voice;
  setThreadMeta: GroupHandlers["setThreadMeta"];
};

export function miscRoutes(store: Store, origin: Origin, hub: MiscHub, services: MiscServices): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const secret = (name: unknown) => connected(hub).secret(name);

  const model = async (forceRefresh = false) => {
    const providers = await hub.models(forceRefresh);
    const current = await hub.backend("model");
    if (!isRecord(current)) throw httpError(404, "model-controls is not enabled");
    return json({ ...current, providers });
  };
  const judgeOf = (read: "slack_judge" | "comment_judge", missing: string) => async () => {
    const [current, providers] = await Promise.all([hub.backend(read), hub.models()]);
    if (!isRecord(current)) throw httpError(404, missing);
    return json({ ...current, provider: "", model: "", providers });
  };
  const judge = judgeOf("slack_judge", "The Slack judge isn't available here");
  const commentJudge = judgeOf("comment_judge", "The comment judge isn't available here");

  return {
    "GET /api/model": auth(() => model()),
    "POST /api/model/refresh": auth(() => model(true)),
    "POST /api/model": auth(async (request) => {
      await model();
      await hub.backend("set_model_options", await readJson(request));
      return model();
    }),
    "GET /api/slack-judge": auth(judge),
    "POST /api/slack-judge": auth(async (request) => {
      await hub.backend("set_slack_judge", await readJson(request));
      return judge();
    }),
    "GET /api/comment-judge": auth(commentJudge),
    "POST /api/comment-judge": auth(async (request) => {
      await hub.backend("set_comment_judge", await readJson(request));
      return commentJudge();
    }),
    "GET /api/comment-watch": auth(async () => json(await hub.backend("comment_watch_list"))),
    "POST /api/comment-watch": auth(async (request) => {
      const body = jsonObject(await readJson(request));
      const file = typeof body.file === "string" ? body.file.trim() : "";
      const home = typeof body.home === "string" ? body.home.trim() : "";
      if (!file || file.length > 500 || !home || home.length > 200) throw httpError(400, "Give a Drive link and a home thread");
      return json(await hub.backend("comment_watch_add", file, home));
    }),
    "DELETE /api/comment-watch/{id}": auth(async (_request, params) => json({ removed: await hub.backend("comment_watch_remove", params.id!) })),
    "GET /api/modules": auth(async () => {
      const modules = await hub.backend("modules");
      if (!Array.isArray(modules)) throw httpError(404, "Modules aren't available here");
      return json(modules);
    }),
    "POST /api/modules/{name}": auth(async (request, params) => json(await hub.backend("set_module", params.name!, jsonObject(await readJson(request))))),
    "GET /api/machine-load": auth(() => {
      if (services.machineLoad === null) throw httpError(404, "machine load isn't available here");
      return json(services.machineLoad.read());
    }),
    "POST /api/voice/speak": auth(async (request) => {
      const body = jsonObject(await readJson(request));
      const [clip, words] = await services.voice.speak(typeof body.text === "string" ? body.text : "", secret);
      return json({ clip, words });
    }),
    "GET /api/voice/providers/{provider}/options": auth(async (_request, { provider }) => json(await services.voice.options(provider!, secret))),
    "POST /api/sessions/{session}/meta": auth(services.setThreadMeta),
  };
}
