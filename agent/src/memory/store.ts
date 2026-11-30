import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MemoryOperation =
  | { action: "add"; content: string }
  | { action: "patch"; old_text: string; content: string }
  | { action: "remove"; old_text: string };

export type MemoryResult = { entries: string[]; chars: number; limit: number };

const DELIMITER = "\n§\n";

function parse(raw: string): string[] {
  return raw.trim().split(/\n§\n/).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * The profile: standing rules and preferences sent with every conversation. It is one small file
 * on purpose. Commands, paths and how-tos live in skills, which load only when a task needs them.
 */
export class MemoryStore {
  readonly #dir: string;
  readonly #limit: number;

  constructor(profileHome: string, limit = 2200) {
    this.#dir = join(profileHome, "memories");
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    this.#limit = limit;
    this.#foldNotes();
  }

  get #path(): string {
    return join(this.#dir, "USER.md");
  }

  /** Profiles used to keep a second file of the agent's own notes; its entries join the profile once. */
  #foldNotes(): void {
    const notes = join(this.#dir, "MEMORY.md");
    if (!existsSync(notes)) return;
    const kept = this.readEntries();
    const added = parse(readFileSync(notes, "utf8")).filter((entry) => !kept.includes(entry));
    if (added.length) this.#write([...kept, ...added]);
    renameSync(notes, join(this.#dir, "MEMORY.md.folded"));
  }

  #write(entries: string[]): string {
    const joined = entries.join(DELIMITER);
    const tmp = `${this.#path}.tmp.${process.pid}`;
    writeFileSync(tmp, joined ? `${joined}\n` : "", "utf8");
    renameSync(tmp, this.#path);
    return joined;
  }

  readEntries(): string[] {
    return existsSync(this.#path) ? parse(readFileSync(this.#path, "utf8")) : [];
  }

  render(): { text: string; chars: number; limit: number } {
    const text = this.readEntries().join(DELIMITER);
    return { text, chars: text.length, limit: this.#limit };
  }

  apply(operations: readonly MemoryOperation[]): MemoryResult {
    const entries = this.readEntries();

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

    const size = entries.join(DELIMITER).length;
    if (size > this.#limit) {
      throw new Error(
        `The profile would exceed its character limit (${size}/${this.#limit}). Remove or shorten entries in the same batch, or put commands, paths and how-tos in a skill instead.`,
      );
    }
    return { entries, chars: this.#write(entries).length, limit: this.#limit };
  }
}
