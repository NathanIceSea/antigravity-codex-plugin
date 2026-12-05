#!/usr/bin/env node
// Runs tests/*.test.mjs with Node's built-in test runner (no real codex calls).
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => join(here, f));
const r = spawnSync(process.execPath, ["--test", ...files, ...process.argv.slice(2)], { stdio: "inherit" });
process.exitCode = r.status ?? 1;
