#!/usr/bin/env bun
import process from "node:process";

if (import.meta.main) {
  const cmd = process.argv[2] ?? "--help";
  if (cmd === "--help" || cmd === "-h") {
    console.log("nako-bun — Nako Bun runtime (serve, sessions, secret, auth, status, profile, migrate)");
    process.exit(0);
  }
  console.error(`Command "${cmd}" is not wired yet.`);
  process.exit(1);
}
