/** Profile model and sign-off controls, machine load, and voice generation routes. */
import { isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import type { MachineLoad } from "../machine/machine_load.ts";
import { httpError, json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import type { Voice } from "../voice/voice.ts";
import { connected, type GroupHandlers } from "./groups.ts";

type MiscHub = Pick<Hub, "backend" | "connected" | "models" | "signOffOn" | "secret">;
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

  const model = async () => {
    const [current, providers] = await Promise.all([hub.backend("model"), hub.models()]);
    if (!isRecord(current)) throw httpError(404, "model-controls is not enabled");
    return json({ ...current, providers });
  };
  const judge = async () => {
    const [current, providers] = await Promise.all([hub.backend("slack_judge"), hub.models()]);
    if (!isRecord(current)) throw httpError(404, "The Slack judge isn't available here");
    return json({ ...current, provider: "", model: "", providers });
  };

  return {
    "GET /api/model": auth(model),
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
    "GET /api/signoff": auth(() => json({ on: hub.signOffOn })),
    "POST /api/signoff": auth(async (request) => {
      const body = jsonObject(await readJson(request));
      if (Object.hasOwn(body, "on")) {
        hub.signOffOn = Boolean(body.on);
        store.setMeta("signoff", hub.signOffOn ? "on" : "off");
      }
      return json({ on: hub.signOffOn });
    }),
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
