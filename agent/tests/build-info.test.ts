import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuildInfo } from "../src/build-info.ts";

test("the portal reports the installed release even when the agent package has an older version", () => {
  const release = mkdtempSync(join(tmpdir(), "nako-build-info-"));
  const agent = join(release, "agent");
  try {
    mkdirSync(agent);
    writeFileSync(join(agent, "package.json"), JSON.stringify({ version: "0.1.2" }));
    expect(readBuildInfo(agent)).toEqual({ version: "0.1.2", build: "0.1.2" });

    writeFileSync(join(release, "VERSION"), "0.1.3\n");
    expect(readBuildInfo(agent)).toEqual({ version: "0.1.3", build: "0.1.3" });
  } finally {
    rmSync(release, { recursive: true, force: true });
  }
});
