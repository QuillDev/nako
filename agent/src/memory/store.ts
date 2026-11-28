import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MemoryTarget = "memory" | "user";

export type MemoryOperation =
  | { action: "add"; content: string }
  | { action: "patch"; old_text: string; content: string }
  | { action: "remove"; old_text: string };

export type MemoryResult = {
  target: MemoryTarget;
  entries: string[];
  chars: number;
  limit: number;
};

const DELIMITER = "\n§\n";

export class MemoryStore {
  readonly #dir: string;
  readonly #limits: Record<MemoryTarget, number>;

  constructor(profileHome: string, limits?: { memory?: number; user?: number }) {
    this.#dir = join(profileHome, "memories");
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    this.#limits = {
      memory: limits?.memory ?? 2200,
      user: limits?.user ?? 1375,
    };
  }

  #filePath(target: MemoryTarget): string {
    return join(this.#dir, target === "memory" ? "MEMORY.md" : "USER.md");
  }

  readEntries(target: MemoryTarget): string[] {
    const path = this.#filePath(target);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return [];
    return raw
      .split(/\n§\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  render(target: MemoryTarget): { text: string; chars: number; limit: number } {
    const entries = this.readEntries(target);
    const text = entries.join(DELIMITER);
    return { text, chars: text.length, limit: this.#limits[target] };
  }

  apply(target: MemoryTarget, operations: readonly MemoryOperation[]): MemoryResult {
    const entries = [...this.readEntries(target)];

    for (const op of operations) {
      if (op.action === "add") {
        const text = op.content.trim();
        if (!text) throw new Error("Cannot add empty memory entry");
        entries.push(text);
      } else if (op.action === "patch") {
        const matches = entries
          .map((e, i) => ({ i, e }))
          .filter(({ e }) => e.includes(op.old_text));
        if (matches.length !== 1) {
          throw new Error(`Expected exactly 1 entry matching old_text, found ${matches.length}`);
        }
        const match = matches[0]!;
        const occurrences = match.e.split(op.old_text).length - 1;
        if (occurrences !== 1) {
          throw new Error(`old_text occurs ${occurrences} times in entry; must be unique`);
        }
        entries[match.i] = match.e.replace(op.old_text, op.content);
      } else {
        const matches = entries
          .map((e, i) => ({ i, e }))
          .filter(({ e }) => e.includes(op.old_text));
        if (matches.length !== 1) {
          throw new Error(`Expected exactly 1 entry matching old_text to remove, found ${matches.length}`);
        }
        entries.splice(matches[0]!.i, 1);
      }
    }

    const joined = entries.join(DELIMITER);
    const limit = this.#limits[target];
    if (joined.length > limit) {
      throw new Error(
        `Memory "${target}" would exceed character limit (${joined.length}/${limit}). Remove or shorten existing entries in the same batch.`,
      );
    }

    const path = this.#filePath(target);
    const tmp = `${path}.tmp.${process.pid}`;
    writeFileSync(tmp, joined ? `${joined}\n` : "", "utf8");
    renameSync(tmp, path);

    return { target, entries, chars: joined.length, limit };
  }
}
