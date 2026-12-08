import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isFullyAbsolute } from "./paths.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const asBootId = (value) => uuid.test(value.trim()) ? value.trim().toLowerCase() : null;
let bootId = null;
let bootProbe;
if (process.platform === "linux") {
  try { bootId = asBootId(readFileSync("/proc/sys/kernel/random/boot_id", "utf8")); } catch {}
}

function capture(exe, args, env = process.env) {
  return new Promise((resolve) => {
    execFile(exe, args, { encoding: "utf8", windowsHide: true, timeout: 4000, maxBuffer: 4096, env },
      (error, stdout) => resolve(error ? null : stdout.trim()));
  });
}

export function currentBootId() { return bootId; }

export async function loadBootId() {
  if (process.platform !== "darwin") return bootId;
  bootProbe ??= capture("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])
    .then((value) => (bootId = value ? asBootId(value) : null));
  return bootProbe;
}

export function linuxStartTime(stat) {
  const end = stat.lastIndexOf(")");
  const field = end >= 0 && stat.slice(end + 1).trim().split(/\s+/)[19];
  return /^\d+$/.test(field || "") ? field : null;
}

/** A missing result is inconclusive. Only compare identities from the same platform format. */
export async function readProcessStartId(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  try {
    if (process.platform === "linux") {
      const start = linuxStartTime(await readFile("/proc/" + pid + "/stat", "utf8"));
      return start && bootId ? "linux:" + bootId + ":" + start : null;
    }
    if (process.platform === "darwin") {
      const boot = await loadBootId();
      const start = await capture("/bin/ps", ["-o", "lstart=", "-p", String(pid)],
        { ...process.env, LC_ALL: "C", TZ: "UTC0" });
      return boot && start && /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}$/.test(start)
        ? "darwin:" + boot + ":" + start.replace(/\s+/g, " ") : null;
    }
    if (process.platform === "win32") {
      const root = process.env.SystemRoot;
      if (!isFullyAbsolute(root)) return null;
      const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (!existsSync(shell)) return null;
      const start = await capture(shell, ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; [Console]::WriteLine([System.Diagnostics.Process]::GetProcessById(" +
          pid + ").StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture))"]);
      return /^\d+$/.test(start || "") ? "win32:" + start : null;
    }
  } catch {}
  return null;
}
