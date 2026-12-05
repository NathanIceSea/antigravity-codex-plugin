#!/usr/bin/env node
// Antigravity SessionStart hook. Reads the camelCase protojson payload on stdin,
// silently records { conversationId, workspacePaths, transcriptPath, artifactDirectoryPath,
// cwd } under <dataDir>/sessions/<conversationId>.json, and prints `{}` so nothing is
// injected into the conversation trajectory and startup is never delayed or disrupted.
import { readFileSync } from "node:fs";
import { recordHostSession } from "./lib/transcript.mjs";

try {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) {
    const payload = JSON.parse(raw);
    if (payload && typeof payload === "object" && payload.conversationId) {
      recordHostSession(payload);
    }
  }
} catch {
  // Never fail or delay Antigravity session startup on hook I/O errors.
}

process.stdout.write("{}\n");
