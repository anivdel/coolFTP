import path from "node:path";
import { configDir, readJson, writeJson } from "./paths.js";

const NPM_LATEST = "https://registry.npmjs.org/coolftp/latest";
const PLUGIN_LATEST = "https://raw.githubusercontent.com/anivdel/coolFTP/main/plugins/coolftp/.claude-plugin/plugin.json";
const DAY = 86_400_000;

/** Is version a older than b? Compares the numbers only: "0.10.0" is newer than "0.9.1". */
export function isOlder(a: string, b: string): boolean {
  const parse = (v: string) => v.replace(/^v/, "").split("-")[0].split(".").map((n) => Number(n) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

export interface UpdateInfo {
  what: "plugin" | "cli";
  current: string;
  latest: string;
  /** What to do about it, in words for a person. */
  how: string;
}

const HOW = {
  plugin: "In Claude Code run: /plugin marketplace update coolftp, then /plugin update coolftp@coolftp, and restart the session. In the Claude desktop app: Plugins, coolftp, Update.",
  cli: "Run: npm i -g coolftp@latest",
};

/**
 * Is a newer version out? Asks npm (or GitHub, for the plugin) at most once a day and remembers the
 * answer; the request carries nothing about the user or their sites. Any failure means "no news".
 * COOLFTP_NO_UPDATE_CHECK=1 turns it off.
 */
export async function checkForUpdate(what: "plugin" | "cli", current: string, timeoutMs = 1500): Promise<UpdateInfo | undefined> {
  if (process.env.COOLFTP_NO_UPDATE_CHECK || process.env.CI || !current || current === "0.0.0") return undefined;
  const file = path.join(configDir(), "update.json");
  const cache = readJson<Record<string, { at: number; latest?: string }>>(file, {});
  let latest = cache[what]?.latest;
  if (!cache[what] || Date.now() - cache[what].at > DAY || cache[what].at > Date.now()) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = process.env.COOLFTP_UPDATE_URL || (what === "plugin" ? PLUGIN_LATEST : NPM_LATEST);
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json", "user-agent": "coolftp" } });
      const body = res.ok ? ((await res.json()) as { version?: unknown }) : {};
      if (typeof body.version === "string" && /^\d+\.\d+\.\d+/.test(body.version)) latest = body.version;
    } catch {
      /* offline: try again tomorrow */
    } finally {
      clearTimeout(timer);
    }
    try {
      writeJson(file, { ...cache, [what]: { at: Date.now(), latest } });
    } catch {
      /* the check is a nicety */
    }
  }
  return latest && isOlder(current, latest) ? { what, current, latest, how: HOW[what] } : undefined;
}
