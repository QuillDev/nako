import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { SkillsStore } from "../skills/store.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const SupportPath = z
  .string()
  .regex(/^(references|templates|scripts|assets)\//, "file_path must start with references/, templates/, scripts/ or assets/");

const SkillOpSchema = z.union([
  z.object({ action: z.literal("create"), name: z.string(), content: z.string().min(1), category: z.string().optional() }),
  z.object({
    action: z.literal("patch"),
    name: z.string(),
    old_string: z.string().min(1),
    new_string: z.string(),
    file_path: z.string().optional(),
    replace_all: z.boolean().optional(),
  }),
  z.object({ action: z.literal("patch"), name: z.string(), content: z.string().min(1) }),
  z.object({ action: z.literal("write_file"), name: z.string(), file_path: SupportPath, file_content: z.string() }),
  z.object({ action: z.literal("remove_file"), name: z.string(), file_path: SupportPath }),
  z.object({ action: z.literal("delete"), name: z.string() }),
]);

type SkillOp = z.infer<typeof SkillOpSchema>;

function insideSkill(dir: string, rel: string): string {
  const root = resolve(dir);
  const target = resolve(root, rel);
  if (!target.startsWith(root + sep)) throw new Error("Invalid file path");
  return target;
}

function applyOp(store: SkillsStore, op: SkillOp): void {
  switch (op.action) {
    case "create":
      store.create(op.name, op.content, op.category);
      return;
    case "patch": {
      const skill = store.find(op.name);
      if (!skill) throw new Error(`Skill "${op.name}" not found`);
      if ("content" in op) {
        writeFileSync(skill.skillFile, op.content, "utf8");
        return;
      }
      const file = op.file_path ? insideSkill(skill.dir, op.file_path) : skill.skillFile;
      if (!existsSync(file)) throw new Error(`${op.file_path ?? "SKILL.md"} not found in skill "${op.name}"`);
      const current = readFileSync(file, "utf8");
      const count = current.split(op.old_string).length - 1;
      if (count === 0) throw new Error(`old_string not found in ${file}`);
      if (count > 1 && !op.replace_all) throw new Error(`old_string matched ${count} times in ${file}; expected 1`);
      writeFileSync(file, op.replace_all ? current.replaceAll(op.old_string, op.new_string) : current.replace(op.old_string, op.new_string), "utf8");
      return;
    }
    case "write_file":
      store.writeLinkedFile(op.name, op.file_path, op.file_content);
      return;
    case "remove_file":
      store.removeLinkedFile(op.name, op.file_path);
      return;
    case "delete":
      store.delete(op.name);
  }
}

export function createSkillTools(store: SkillsStore): RegisteredTool[] {
  const list = defineTool({
    name: "skills_list",
    description: "List available skills (name, description, category).",
    parameters: z.object({ category: z.string().optional() }),
    execute: async ({ category }) => ({
      skills: store.list(category).map((s) => ({ name: s.name, description: s.description, category: s.category })),
    }),
  });

  const view = defineTool({
    name: "skill_view",
    description: "Load a skill's SKILL.md (plus its linked files list), or one linked file with file_path. `dir` is the skill's folder on disk: run its scripts and read its files from there, never search for them.",
    parameters: z.object({ name: z.string().min(1), file_path: z.string().optional() }),
    execute: async ({ name, file_path }) => {
      const v = store.view(name, file_path);
      return { name: v.name, description: v.description, category: v.category, path: file_path ?? "SKILL.md", dir: v.dir, content: v.content, linked_files: v.linkedFiles };
    },
  });

  const manage = defineTool({
    name: "skill_manage", deferred: true,
    description:
      "Create, patch or delete skills and their supporting files. The operations apply atomically: any failure rolls every touched skill back.",
    parameters: z.object({ operations: z.array(SkillOpSchema).min(1) }),
    execute: async ({ operations }) => {
      const backupRoot = mkdtempSync(join(tmpdir(), "nako-skill-backup-"));
      const snapshots = new Map<string, string | null>();
      try {
        for (const [i, op] of operations.entries()) {
          if (!snapshots.has(op.name)) {
            const existing = store.find(op.name);
            if (existing) {
              const copy = join(backupRoot, String(snapshots.size));
              cpSync(existing.dir, copy, { recursive: true });
              snapshots.set(op.name, `${existing.dir}\0${copy}`);
            } else {
              snapshots.set(op.name, null);
            }
          }
          try {
            applyOp(store, op);
          } catch (err) {
            for (const [name, snap] of snapshots) {
              const now = store.find(name);
              if (now) rmSync(now.dir, { recursive: true, force: true });
              if (snap) {
                const [dir, copy] = snap.split("\0") as [string, string];
                rmSync(dir, { recursive: true, force: true });
                cpSync(copy, dir, { recursive: true });
              }
            }
            return { error: `Operation ${i + 1} (${op.action} ${op.name}) failed: ${(err as Error).message}. No changes were kept.` };
          }
        }
      } finally {
        rmSync(backupRoot, { recursive: true, force: true });
      }
      return { success: true, applied: operations.length, skills: [...snapshots.keys()] };
    },
  });

  return [list, view, manage];
}
