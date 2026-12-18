import { z } from "zod";
import { createDesktopTools, defineModule, desktopManager, reapDesktops, viewDesktop } from "../api.ts";

const Name = z.string();

export const desktops = defineModule({
  name: "desktops",
  title: "Desktops",
  settings: z.object({}),
  tools: (ctx) => createDesktopTools({
    rootHome: ctx.rootHome,
    chats: ctx.chatLiveness,
    config: async () => {
      // A turn can still hold the tool after the module is switched off.
      const config = await ctx.config();
      if (!config.modules?.desktops?.enabled) throw new Error("Desktops is off");
      return config;
    },
  }),
  methods: (ctx, config) => {
    const manager = desktopManager(config, ctx.rootHome);
    const action = async (method: "stop" | "purge", value: unknown) => {
      const name = Name.parse(value);
      if (!manager.read(name)) throw new Error("No desktop with that name");
      await manager[method](name);
      return null;
    };
    return {
      list: () => manager.statuses(),
      chat: (platform, chat, session, signal, capture) => manager.forChat(
        Name.parse(platform), Name.parse(chat), Name.parse(session),
        signal instanceof AbortSignal ? signal : undefined, capture === true, ctx.chatLiveness,
      ),
      open: (value, createOnly) => manager.open(Name.parse(value), null, { createOnly: createOnly === true }),
      stop: (value) => action("stop", value),
      purge: (value) => action("purge", value),
      view: (name, request) => viewDesktop(manager, Name.parse(name), request),
      preview: (value) => manager.preview(Name.parse(value)),
    };
  },
  start: async (ctx) => {
    ctx.every(5 * 60_000, async () => {
      const config = await ctx.config();
      if (!config.modules?.desktops?.enabled) return;
      const { stopped, purged } = await reapDesktops(desktopManager(config, ctx.rootHome), ctx.chatLiveness);
      if (stopped.length) console.log(`desktops: stopped idle ${stopped.join(", ")}`);
      if (purged.length) console.log(`desktops: purged ${purged.join(", ")} (their chats ended)`);
    });
    return {};
  },
});
