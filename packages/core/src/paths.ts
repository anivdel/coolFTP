import os from "node:os";
import path from "node:path";
import fs from "node:fs";

let migrated = false;
let syncedAt = 0;
/** Long-lived processes (the MCP server, the app) look at the older folders again this often. */
const SYNC_EVERY_MS = 5000;

/**
 * Where coolFTP keeps sites, history, known hosts and the hub file.
 *
 * On Windows this is %USERPROFILE%\.coolftp, not %APPDATA%\coolftp. Packaged apps (the Claude
 * desktop app is an MSIX package) get a private copy of %APPDATA%: a file written there from
 * inside the package lands in its LocalCache folder and from then on hides the real file from
 * every process in that package. The home folder is not redirected, so the app, the CLI and an
 * MCP server started by Claude Desktop all see the same files.
 */
export function configDir(): string {
  if (process.env.COOLFTP_HOME) {
    fs.mkdirSync(process.env.COOLFTP_HOME, { recursive: true });
    return process.env.COOLFTP_HOME;
  }
  if (process.platform !== "win32") {
    const base = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "coolftp");
    fs.mkdirSync(base, { recursive: true });
    return base;
  }
  const base = path.join(os.homedir(), ".coolftp");
  fs.mkdirSync(base, { recursive: true });
  if (!migrated) {
    migrated = true;
    try {
      migrateLegacyConfig(base);
    } catch {
      /* best effort: a failed migration leaves an empty config, never a broken one */
    }
  }
  if (Date.now() - syncedAt >= SYNC_EVERY_MS) {
    syncedAt = Date.now();
    try {
      syncLegacyConfig(base);
    } catch {
      /* best effort: the sites already here keep working */
    }
  }
  return base;
}

/** The Windows config folder used up to 0.1.4. Undefined elsewhere or with COOLFTP_HOME set. */
export function legacyConfigDir(): string | undefined {
  if (process.platform !== "win32" || process.env.COOLFTP_HOME) return undefined;
  return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "coolftp");
}

/** Sandboxed copies of the legacy config that packaged apps wrote under their LocalCache. */
export function sandboxShadowDirs(): string[] {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return [];
  const packages = path.join(process.env.LOCALAPPDATA, "Packages");
  const out: string[] = [];
  try {
    for (const name of fs.readdirSync(packages)) {
      const dir = path.join(packages, name, "LocalCache", "Roaming", "coolftp");
      if (fs.existsSync(dir)) out.push(dir);
    }
  } catch {
    /* no Packages folder */
  }
  return out;
}

const MIGRATED_MARKER = "migrated.json";
const SKIP = new Set(["hub.json", MIGRATED_MARKER]);

/**
 * One-time move from %APPDATA%\coolftp to the new folder. Copies, never deletes, the old files.
 *
 * Sandboxed copies are moved aside first (renamed to coolftp.sandbox-bak-<date>), so a process
 * running inside a package reads the real %APPDATA% files rather than its stale copy. Sites and
 * files that only exist in a sandboxed copy are added after, so nothing saved there is lost.
 */
export function migrateLegacyConfig(target: string): void {
  if (fs.existsSync(path.join(target, MIGRATED_MARKER)) || fs.existsSync(path.join(target, "sites.json"))) return;
  const legacy = legacyConfigDir();
  if (!legacy) return;

  const stamp = new Date().toISOString().slice(0, 10);
  const shadows: string[] = [];
  for (const dir of sandboxShadowDirs()) {
    let dest = `${dir}.sandbox-bak-${stamp}`;
    for (let i = 2; fs.existsSync(dest); i++) dest = `${dir}.sandbox-bak-${stamp}-${i}`;
    try {
      fs.renameSync(dir, dest);
      shadows.push(dest);
    } catch {
      shadows.push(dir);
    }
  }

  const copied: string[] = [];
  if (fs.existsSync(legacy)) copyMissing(legacy, target, copied);
  for (const dir of shadows) {
    mergeSites(path.join(dir, "sites.json"), path.join(target, "sites.json"), copied);
    copyMissing(dir, target, copied);
  }
  writeJson(path.join(target, MIGRATED_MARKER), { from: legacy, sandboxCopies: shadows, files: copied.length, at: new Date().toISOString() });
}

interface MigrationMarker {
  at?: string;
  /** Every site name seen in an older folder or here, so one removed here never comes back. */
  seenSites?: string[];
  /** Per older folder: its files' modification times and what its sites looked like at the last look. */
  sources?: Record<string, { files: Record<string, number>; sites?: Record<string, string> }>;
  [key: string]: unknown;
}

type StoredSite = { name: string } & Record<string, unknown>;

const readSites = (file: string): StoredSite[] => (readJson<{ sites?: StoredSite[] }>(file, {}).sites ?? []).filter((s) => s?.name);
const siteKey = (s: { name: string }) => s.name.toLowerCase();
/** A saved site as one comparable string, whatever order its fields were written in. */
const siteShape = (s: StoredSite) => JSON.stringify(Object.entries(s).sort(([a], [b]) => (a < b ? -1 : 1)));

function mtimeOf(file: string): number {
  try {
    return Math.floor(fs.statSync(file).mtimeMs);
  } catch {
    return 0;
  }
}

/**
 * The move to the home folder happens once, but a coolFTP up to 0.1.4 (an app or plugin that was
 * not updated yet) keeps writing to the old folders after it. Pick up what it adds there: new
 * sites, edits to sites nobody changed here since, deploy history, and a license.
 *
 * A site removed here stays removed, and nothing is ever written to the old folders.
 */
export function syncLegacyConfig(target: string): void {
  const markerFile = path.join(target, MIGRATED_MARKER);
  const legacy = legacyConfigDir();
  if (!legacy || !fs.existsSync(markerFile)) return;
  const marker = readJson<MigrationMarker>(markerFile, {});
  const migratedAt = Date.parse(marker.at ?? "") || 0;
  const shadows = sandboxShadowDirs();
  const sitesFile = path.join(target, "sites.json");
  let changed = false;

  for (const dir of [legacy, ...shadows]) {
    if (!fs.existsSync(dir)) continue;
    const known = marker.sources?.[dir];
    const files: Record<string, number> = { ...known?.files };
    const fresh = (rel: string) => {
      const m = mtimeOf(path.join(dir, rel));
      if (!m || files[rel] === m) return false;
      files[rel] = m;
      changed = true;
      return true;
    };
    let shapes = known?.sites;

    if (fresh("sites.json")) {
      const theirs = readSites(path.join(dir, "sites.json"));
      const ours = readSites(sitesFile);
      const untouched = mtimeOf(sitesFile) <= migratedAt;
      // First look since the move. A file older than the move holds nothing new.
      if (!shapes) {
        const base = files["sites.json"] <= migratedAt ? theirs : untouched ? ours : [];
        shapes = Object.fromEntries(base.map((s) => [siteKey(s), siteShape(s)]));
        if (files["sites.json"] <= migratedAt) marker.seenSites = [...(marker.seenSites ?? []), ...theirs.map(siteKey)];
      }
      const seen = new Set([...(marker.seenSites ?? []), ...ours.map(siteKey)]);
      let wrote = false;
      for (const s of theirs) {
        const i = ours.findIndex((o) => siteKey(o) === siteKey(s));
        if (i < 0) {
          if (seen.has(siteKey(s))) continue;
          ours.push(s);
          wrote = true;
        } else if (dir === legacy && !shadows.length) {
          // Inside a package with its own copy, "the old folder" is that copy, so edits are only
          // followed when there is a single version of it.
          const before = shapes[siteKey(s)];
          if (before && siteShape(s) !== before && siteShape(ours[i]) === before) {
            ours[i] = s;
            wrote = true;
          }
        }
        seen.add(siteKey(s));
      }
      if (wrote) writeJson(sitesFile, { sites: ours }, 0o600);
      marker.seenSites = [...seen].sort();
      shapes = Object.fromEntries(theirs.map((s) => [siteKey(s), siteShape(s)]));
    }

    let histories: string[] = [];
    try {
      histories = fs.readdirSync(path.join(dir, "history")).filter((n) => n.endsWith(".json"));
    } catch {
      /* no history there */
    }
    for (const n of histories) if (fresh(`history/${n}`)) mergeHistory(path.join(dir, "history", n), path.join(target, "history", n));

    // A key activated in an older coolFTP after the move.
    if (fresh("license.json") && files["license.json"] > migratedAt && !fs.existsSync(path.join(target, "license.json"))) {
      fs.copyFileSync(path.join(dir, "license.json"), path.join(target, "license.json"));
    }
    marker.sources = { ...marker.sources, [dir]: { files, sites: shapes } };
  }
  if (changed) writeJson(markerFile, marker);
}

/** Deploy records from an older folder that are not here yet, newest first as `history` expects. */
function mergeHistory(from: string, to: string): void {
  type Rec = { id?: string; at?: string };
  const theirs = readJson<Rec[]>(from, []);
  const ours = readJson<Rec[]>(to, []);
  if (!Array.isArray(theirs) || !Array.isArray(ours)) return;
  const have = new Set(ours.map((r) => r.id));
  const add = theirs.filter((r) => r?.id && !have.has(r.id));
  if (!add.length) return;
  writeJson(to, [...ours, ...add].sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? ""))).slice(0, 200));
}

function copyMissing(from: string, to: string, copied: string[]): void {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.endsWith(".tmp")) continue;
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      copyMissing(src, dest, copied);
    } else if (entry.isFile() && !fs.existsSync(dest)) {
      fs.copyFileSync(src, dest);
      copied.push(dest);
    }
  }
}

/** Add sites from `from` whose names are not already in `to`. */
function mergeSites(from: string, to: string, copied: string[]): void {
  if (!fs.existsSync(from) || !fs.existsSync(to)) return;
  const extra = readJson<{ sites?: { name: string }[] }>(from, {}).sites ?? [];
  const current = readJson<{ sites?: { name: string }[] }>(to, {}).sites ?? [];
  const have = new Set(current.map((s) => s.name.toLowerCase()));
  const add = extra.filter((s) => s?.name && !have.has(s.name.toLowerCase()));
  if (!add.length) return;
  writeJson(to, { sites: [...current, ...add] });
  copied.push(to);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** `mode` applies on macOS and Linux: 0o600 for files that hold passwords or keys. */
export function writeJson(file: string, data: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
}

/** Join remote (posix) paths and normalise. */
export function rjoin(...parts: string[]): string {
  const joined = path.posix.join(...parts.map((p) => p.replace(/\\/g, "/")));
  return joined === "" ? "/" : joined;
}

export function rdirname(p: string): string {
  return path.posix.dirname(p.replace(/\\/g, "/"));
}

export function rbasename(p: string): string {
  return path.posix.basename(p.replace(/\\/g, "/"));
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function expandHome(p: string): string {
  if (p.startsWith("~")) return path.join(os.homedir(), p.slice(1));
  return p;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function shortId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}
