/** Profile model and sign-off controls, machine and PR reads, and voice requests. */
import { deflateSync, gzipSync } from "node:zlib";
import type { Hub } from "../hub/api.ts";
import type { MachineLoad } from "../machine/machine_load.ts";
import { PyError } from "../machine/py.ts";
import type { PRService } from "../prs/io.ts";
import { PyValueError } from "../pyjson.ts";
import { httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { isDict, pyContains, pyEq, pyGet, pyItem, pyIter, pyJson, pyStr, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import type { Voice } from "../voice/voice.ts";
import { connected, type GroupHandlers } from "./groups.ts";

type MiscHub = Pick<Hub, "backend" | "connected" | "models" | "signOffOn" | "signOffModels" | "secret">;
export type MiscServices = {
  prs: Pick<PRService, "snapshot"> | null;
  machineLoad: MachineLoad | null;
  voice: Voice;
  setThreadMeta: GroupHandlers["setThreadMeta"];
};

function dict(value: unknown) {
  if (!isDict(value)) throw new TypeError("expected a Python dict");
  return value;
}

const fields = (value: unknown) => new Map<string, unknown>(value instanceof Map ? value : Object.entries(dict(value)));

function compressedJson(request: Request, value: unknown) {
  const accept = request.headers.get("Accept-Encoding")?.toLowerCase() ?? "";
  // Python tests for substrings, in this order, without looking at quality values.
  const encoding = accept.includes("deflate") ? "deflate" : accept.includes("gzip") ? "gzip" : null;
  if (encoding === null) return json(value);
  const bytes = (encoding === "deflate" ? deflateSync : gzipSync)(pyJson(value));
  return new Response(new Uint8Array(bytes), { headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Encoding": encoding,
    "Content-Length": String(bytes.length),
  } });
}

export function miscRoutes(store: Store, origin: Origin, hub: MiscHub, services: MiscServices): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const secret = (name: unknown) => connected(hub).secret(name);

  const model = async () => {
    const [current, providers] = await Promise.all([hub.backend("model"), hub.models()]);
    if (current === null) throw httpError(404, "model-controls is not enabled");
    return json(fields(current).set("providers", providers));
  };
  const judge = async () => {
    const [current, providers] = await Promise.all([hub.backend("slack_judge"), hub.models()]);
    if (current === null) throw httpError(404, "The Slack judge isn't available here");
    return json(fields(current).set("provider", "").set("model", "").set("providers", providers));
  };
  const signoff = async () => {
    const [current, providers] = await Promise.all([hub.backend("sign_off_model"), hub.signOffModels()]);
    const view = new Map<string, unknown>([["on", hub.signOffOn]]);
    for (const [key, value] of fields(current)) view.set(key, value);
    return json(view.set("providers", providers));
  };

  return {
    "GET /api/model": auth(model),
    "POST /api/model": auth(async (request) => {
      await model(); // Even a malformed write first reads both the current model and its catalog.
      await hub.backend("set_model_options", await readJson(request, true));
      return model();
    }),
    "GET /api/slack-judge": auth(judge),
    "POST /api/slack-judge": auth(async (request) => {
      await hub.backend("set_slack_judge", await readJson(request, true));
      return judge();
    }),
    "GET /api/signoff": auth(signoff),
    "POST /api/signoff": auth(async (request) => {
      const body = await readJson(request, true);
      if (pyContains(body, "on")) {
        hub.signOffOn = pyTruthy(pyItem(body, "on"));
        store.setMeta("signoff", hub.signOffOn ? "on" : "off");
      }
      const pick = pyGet(dict(body), "model");
      if (pyTruthy(pick)) {
        const from = pyGet(dict(body), "provider");
        const provider = pyStr(pyTruthy(from) ? from : ""), name = pyStr(pick);
        const offered = await hub.signOffModels();
        if (!pyIter(offered).some(p => pyEq(pyItem(p, "provider"), provider) && pyContains(pyItem(p, "models"), name))) {
          throw httpError(400, "That model isn't available");
        }
        await hub.backend("set_sign_off_model", provider, name);
      }
      return signoff();
    }),
    "GET /api/prs": auth(async (request) => {
      if (services.prs === null) throw httpError(404, "PR tracking is not enabled");
      const query = new URL(request.url).searchParams;
      const flag = (key: string) => ["1", "true", "yes"].some(value => query.get(key) === value);
      return compressedJson(request, await services.prs.snapshot({ refresh: flag("refresh"), passive: flag("passive") }));
    }),
    "GET /api/machine-load": auth(() => {
      if (services.machineLoad === null) throw httpError(404, "machine load isn't available here");
      try {
        return json(services.machineLoad.read());
      } catch (error) {
        if (error instanceof PyError && ["ValueError", "UnicodeDecodeError"].includes(error.type)) throw new PyValueError(error.message);
        throw error;
      }
    }),
    "POST /api/voice/speak": auth(async (request) => {
      const text = pyGet(dict(await readJson(request, true)), "text");
      const [clip, words] = await services.voice.speak(pyStr(pyTruthy(text) ? text : ""), secret);
      return json({ clip, words });
    }),
    "GET /api/voice/providers/{provider}/options": auth(async (_request, { provider }) => json(await services.voice.options(provider!, secret))),
    "POST /api/sessions/{session}/meta": auth(services.setThreadMeta),
  };
}
