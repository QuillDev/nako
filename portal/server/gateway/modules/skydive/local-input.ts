import { z } from "zod";
import type { DesktopInput, MachineLease } from "../api.ts";

export type Input = z.infer<typeof DesktopInput>;
type Display = MachineLease["display"];
export type Step = { clear?: boolean; reply?: string; draw?: unknown; events: Input[]; delay?: number };

const pixel = z.int().min(0).max(1599);
const point = { x: pixel, y: pixel };
const target = { x: pixel.optional(), y: pixel.optional() };
const button = z.enum(["left", "right"]).default("left");
const count = z.int().min(1).max(3).optional();
const delta = z.number().min(-4096).max(4096).optional();
const keyName = z.string().min(1).max(32);
const waitTime = z.number().nonnegative().optional();
const inkColor = z.string().max(64).optional();
const inkPoints = z.array(z.unknown()).max(4096).optional();
const inkFields = { points: inkPoints, color: inkColor, size: z.number().finite().optional(), x: z.unknown().optional(), y: z.unknown().optional(), at: z.unknown().optional(), origin: z.unknown().optional() };
const overlay = z.discriminatedUnion("type", [
  z.object({ type: z.literal(["annotations.clear", "computer.annotations.clear", "drawing.clear"]) }),
  z.object({ type: z.literal("computer.confirm.cancel") }),
  z.object({ type: z.literal(["text1", "computer.text1", "drawing.text1"]), text: z.string().max(8192), ...inkFields }),
  z.object({ type: z.literal(["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "eraser"]), ...inkFields }),
  z.object({ type: z.literal("computer.ink"), tool: z.enum(["text1", "pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "eraser"]), text: z.string().max(8192).optional(), ...inkFields }),
]);
const command = z.discriminatedUnion("type", [
  ...overlay.options,
  z.strictObject({ type: z.literal("computer.move"), ...point }),
  z.strictObject({ type: z.literal("computer.click"), ...target, button, count, clicks: count }),
  z.strictObject({ type: z.literal("computer.drag"), from: z.strictObject(point), to: z.strictObject(point), button }),
  z.strictObject({ type: z.literal("computer.scroll"), x: pixel.optional(), y: delta, dx: delta, dy: delta, delta_x: delta, delta_y: delta }),
  z.strictObject({ type: z.literal("computer.text"), text: z.string().min(1).max(8192).refine(text => !text.includes("\0")) }),
  z.strictObject({ type: z.literal("computer.press"), key: keyName.optional(), character: keyName.optional() }),
  z.strictObject({ type: z.literal("computer.hotkey"), keys: keyName.array().min(1).max(5).optional(), name: z.literal("spotlight").optional() }),
  z.strictObject({ type: z.literal("computer.hold"), key: keyName }),
  z.strictObject({ type: z.literal("computer.release"), key: keyName.optional() }),
  z.strictObject({ type: z.literal(["computer.wait", "computer.sleep"]), ms: waitTime, seconds: waitTime, duration: waitTime }),
]);

// A partial update may omit the type. Stop on unsupported types as soon as
// they appear, including approval requests or a hangup reusing a previous id.
export const commandType = z.enum(command.options.flatMap(option => [...option.shape.type.values]));

function invalid(): never { throw new Error("Unsupported desktop action"); }

const keys = new Map(Object.entries({
  escape: 1, esc: 1, backspace: 14, tab: 15, enter: 28, return: 28, space: 57, " ": 57,
  home: 102, up: 103, pageup: 104, left: 105, right: 106, end: 107, down: 108, pagedown: 109, delete: 111,
}));
const modifier = (key: string, platform: Display["platform"]) => {
  switch (key.toLowerCase()) {
    case "ctrl": case "control": return platform === "macos" ? 97 : 29;
    case "command": case "cmd": case "meta": case "win": return platform === "macos" ? 29 : 125;
    case "shift": return 42;
    case "option": case "alt": return 56;
    default: return invalid();
  }
};

// Printable US keys in evdev order, starting at code 2. Spaces skip named keys.
const plain = "1234567890-=  qwertyuiop[]  asdfghjkl;'` \\zxcvbnm,./";
const shifted = "!@#$%^&*()_+  QWERTYUIOP{}  ASDFGHJKL:\"~ |ZXCVBNM<>?";
const edge = (code: number, down: boolean): Input => ({ kind: "key", code, down });

function chord(names: string[], platform: Display["platform"], held: Map<number, string>): Step {
  const mods: number[] = names.slice(0, -1).map(name => modifier(name, platform));
  const key = names.at(-1)!;
  const shift = key.length === 1 && key !== " " && shifted.includes(key);
  if (shift && !mods.includes(42)) mods.push(42);
  const offset = key.length === 1 ? (shift ? shifted : plain).indexOf(key) : -1;
  const code = keys.get(key.toLowerCase()) ?? (offset >= 0 ? offset + 2 : modifier(key, platform));
  if (held.has(code) || mods.includes(code) || new Set(mods).size !== mods.length) invalid();
  const codes = [...mods.filter(m => !held.has(m)), code];
  return { events: [...codes.map(c => edge(c, true)), ...codes.toReversed().map(c => edge(c, false))] };
}

const scale = (value: number | undefined, size: number) => {
  if (value === undefined || !Number.isInteger(value) || value < 0 || value >= size) invalid();
  return Math.round(value * 65535 / (size - 1));
};

function pointer(display: Display, { x, y }: { x?: number; y?: number }): Input[] {
  if (x === undefined && y === undefined) return [];
  return [{ kind: "motion", x: scale(x, display.width), y: scale(y, display.height) }];
}

function scroll(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.scroll" }>): Step {
  const { dx, dy, delta_x, delta_y, x, y } = action;
  if ((dx !== undefined && delta_x !== undefined) || (dy !== undefined && delta_y !== undefined)) invalid();
  const legacy = x === undefined && dx === undefined && dy === undefined && delta_x === undefined && delta_y === undefined;
  // Freefall uses a lone y for the legacy vertical delta, negative for down.
  const horizontal = dx ?? delta_x ?? 0;
  const vertical = dy ?? delta_y ?? (legacy ? y : 0) ?? 0;
  if (!horizontal && !vertical) invalid();
  const events = legacy ? [] : pointer(display, action);
  events.push({ kind: "scroll", dx: -horizontal || 0, dy: -vertical || 0 });
  return { events };
}

function click(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.click" }>): Step {
  if (action.count && action.clicks) invalid();
  const events = pointer(display, action);
  for (let i = 0; i < (action.count ?? action.clicks ?? 1); i++) {
    for (const down of [true, false]) events.push({ kind: "button", right: action.button === "right", down });
  }
  return { events };
}

/** Translate commands into input events, waits, drawings or replies, never shell actions. */
export function desktopStep(display: Display, raw: unknown, held: Map<number, string>): Step {
  const action = command.parse(raw);
  const { platform } = display;
  switch (action.type) {
    case "computer.move": return { events: pointer(display, action) };
    case "computer.click": return click(display, action);
    case "computer.drag": {
      const right = action.button === "right";
      return { events: [...pointer(display, action.from), { kind: "button", right, down: true },
        ...pointer(display, action.to), { kind: "button", right, down: false }] };
    }
    case "computer.scroll": return scroll(display, action);
    case "computer.text": return { events: [{ kind: "text", value: action.text }] };
    case "computer.hold": case "computer.release": return hold(action.key, action.type === "computer.hold", platform, held);
    case "computer.press":
      if (!!action.key === !!action.character) invalid();
      return chord([action.key ?? action.character!], platform, held);
    case "computer.hotkey":
      if (!!action.keys === !!action.name) invalid();
      return chord(action.keys ?? (platform === "macos" ? ["cmd", "space"] : ["win"]), platform, held);
    case "computer.wait": case "computer.sleep": return waitStep(action);
    default: return overlayStep(action);
  }
}

function overlayStep(action: z.infer<typeof overlay>): Step {
  switch (action.type) {
    // Drawings can appear in the overlay. Text replies go to the driver, not the viewer or keyboard.
    case "annotations.clear": case "computer.annotations.clear": case "drawing.clear": return { events: [], clear: true };
    case "computer.confirm.cancel": return { events: [] };
    case "text1": case "computer.text1": case "drawing.text1": return { events: [], reply: action.text, draw: action };
    case "pen": case "pen2": case "pen3": case "pen4": case "pen5": case "pen6": case "pen7": case "eraser":
      return { events: [], draw: action };
    case "computer.ink":
      return { events: [], reply: action.tool === "text1" ? action.text : undefined, draw: action };
  }
}

function waitStep({ ms, seconds: secs, duration, type }: Extract<z.infer<typeof command>, { ms?: number }>): Step {
  if ([ms, secs, duration].filter(v => v !== undefined).length > 1) invalid();
  const delay = ms ?? 1000 * (secs ?? duration ?? (type === "computer.sleep" ? 0.1 : 0.25));
  // Match Freefall’s wait cap without relaxing input freshness.
  return { events: [], delay: Math.min(2000, delay) };
}

function hold(key: string | undefined, down: boolean, platform: Display["platform"], held: Map<number, string>): Step {
  if (!key) {
    held.clear();
    return { events: [{ kind: "release" }] };
  }
  const code = modifier(key, platform);
  if (down) held.set(code, key);
  else held.delete(code);
  return { events: [{ kind: "key", code, down }] };
}
