/*
 * Config folder tests (Windows): the built CLI keeps its config in %USERPROFILE%\.coolftp and
 * moves an existing %APPDATA%\coolftp there on first run, including sites that only exist in a
 * packaged app's sandboxed copy (the Claude desktop app is an MSIX package). Runs against fake
 * USERPROFILE, APPDATA and LOCALAPPDATA folders, never the real ones.
 *   node scripts/config/test.cjs
 */
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

if (process.platform !== "win32") {
  console.log("config: skipped (Windows only)");
  process.exit(0);
}

const ROOT = path.resolve(__dirname, "..", "..");
const CLI = path.join(ROOT, "packages", "cli", "dist", "coolftp.js");

let failures = 0;
const check = (name, cond, extra) => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${extra && !cond ? "  " + extra : ""}`);
  if (!cond) failures++;
};
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2));
};
const site = (name) => ({ name, protocol: "sftp", host: `${name.toLowerCase()}.example.com`, port: 22, username: "u", remoteRoot: "/" });

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coolftp-cfg-"));
  const dirs = {
    root,
    home: path.join(root, "home"),
    appdata: path.join(root, "home", "AppData", "Roaming"),
    local: path.join(root, "home", "AppData", "Local"),
  };
  dirs.legacy = path.join(dirs.appdata, "coolftp");
  dirs.shadow = path.join(dirs.local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "coolftp");
  dirs.config = path.join(dirs.home, ".coolftp");
  for (const d of [dirs.home, dirs.appdata, dirs.local]) fs.mkdirSync(d, { recursive: true });
  const env = { ...process.env, USERPROFILE: dirs.home, HOME: dirs.home, APPDATA: dirs.appdata, LOCALAPPDATA: dirs.local, NO_COLOR: "1" };
  delete env.COOLFTP_HOME;
  dirs.cli = (args, extraEnv = {}) =>
    JSON.parse(execFileSync("node", [CLI, "--direct", "--json", ...args], { env: { ...env, ...extraEnv }, encoding: "utf8", cwd: root }));
  return dirs;
}
const names = (sites) => sites.map((s) => s.name).sort().join(",");

console.log("config: migration from %APPDATA% with a stale sandboxed copy");
{
  const t = sandbox();
  write(path.join(t.legacy, "sites.json"), { sites: [site("coolFTP"), site("Blog")] });
  write(path.join(t.legacy, "history", "coolftp.json"), [{ id: "real" }]);
  write(path.join(t.legacy, "hub.json"), { port: 1, token: "x", pid: 1 });
  // The sandboxed copy is stale: it predates "Blog" and has its own older history.
  write(path.join(t.shadow, "sites.json"), { sites: [site("coolFTP"), site("SandboxOnly")] });
  write(path.join(t.shadow, "history", "coolftp.json"), [{ id: "stale" }]);
  write(path.join(t.shadow, "history", "sandboxonly.json"), [{ id: "sbx" }]);

  const sites = t.cli(["site", "list"]);
  check("real sites plus sandbox-only sites are listed", names(sites) === "Blog,SandboxOnly,coolFTP", names(sites));
  check("config lives in %USERPROFILE%\\.coolftp", fs.existsSync(path.join(t.config, "sites.json")));
  const hist = JSON.parse(fs.readFileSync(path.join(t.config, "history", "coolftp.json"), "utf8"));
  check("history comes from the real folder, not the stale copy", hist[0]?.id === "real", JSON.stringify(hist));
  check("history only in the sandboxed copy is kept", fs.existsSync(path.join(t.config, "history", "sandboxonly.json")));
  check("hub.json is not copied", !fs.existsSync(path.join(t.config, "hub.json")));
  check("legacy folder is left in place", fs.existsSync(path.join(t.legacy, "sites.json")));
  const pkgCache = path.dirname(t.shadow);
  const baks = fs.readdirSync(pkgCache).filter((n) => n.startsWith("coolftp.sandbox-bak-"));
  check("sandboxed copy is moved aside", !fs.existsSync(t.shadow) && baks.length === 1, fs.readdirSync(pkgCache).join(","));
  check("migration marker is written", fs.existsSync(path.join(t.config, "migrated.json")));

  // An older app or plugin that was not updated keeps writing to the old folder: pick up what it adds.
  write(path.join(t.legacy, "sites.json"), { sites: [site("coolFTP"), { ...site("Blog"), host: "new.example.com" }, site("Later")] });
  write(path.join(t.legacy, "history", "coolftp.json"), [{ id: "newer", at: "2026-12-01T00:00:00Z" }, { id: "real", at: "2026-10-01T00:00:00Z" }]);
  const later = t.cli(["site", "list"]);
  check("a site added to the old folder after the move is picked up", names(later) === "Blog,Later,SandboxOnly,coolFTP", names(later));
  check("an edit made there is followed when nothing changed here", later.find((s) => s.name === "Blog").host === "new.example.com", JSON.stringify(later));
  const merged = JSON.parse(fs.readFileSync(path.join(t.config, "history", "coolftp.json"), "utf8"));
  check("deploys recorded there join the history, newest first", merged.map((r) => r.id).join(",") === "newer,real", JSON.stringify(merged));
  t.cli(["site", "remove", "Later"]);
  t.cli(["site", "add", "Blog", "--host", "mine.example.com", "--user", "u"]);
  write(path.join(t.legacy, "sites.json"), { sites: [site("coolFTP"), { ...site("Blog"), host: "theirs.example.com" }, site("Later")] });
  const kept = t.cli(["site", "list"]);
  check("a site removed here does not come back", names(kept) === "Blog,SandboxOnly,coolFTP", names(kept));
  check("an edit made here wins over one made there", kept.find((s) => s.name === "Blog").host === "mine.example.com", JSON.stringify(kept));

  const status = t.cli(["status"]);
  check("status reports the new config folder", status.configDir === t.config, status.configDir);
  check("status has no sandbox note once migrated", !status.note, status.note);

  // An older coolFTP inside the package writes a fresh sandboxed copy after migration.
  write(path.join(t.shadow, "sites.json"), { sites: [site("Stale")] });
  const again = t.cli(["status"]);
  check("a new sandboxed copy gets a note", typeof again.note === "string" && again.note.includes(t.config), again.note);
  check("the note does not send the user to the app", !/open the app/i.test(again.note || ""), again.note);
  check("a site saved in the new sandboxed copy is picked up", names(t.cli(["site", "list"])) === "Blog,SandboxOnly,Stale,coolFTP");
  check("the older folders are never written to", JSON.parse(fs.readFileSync(path.join(t.legacy, "sites.json"), "utf8")).sites.length === 3 && fs.existsSync(path.join(t.shadow, "sites.json")));
}

console.log("config: moved by 0.2.0, then an older plugin kept saving sites to the old folder");
{
  const t = sandbox();
  const moved = new Date(Date.now() - 60 * 86400e3);
  write(path.join(t.config, "sites.json"), { sites: [site("One"), site("Two")] });
  fs.utimesSync(path.join(t.config, "sites.json"), moved, moved);
  write(path.join(t.config, "migrated.json"), { from: t.legacy, sandboxCopies: [], files: 2, at: moved.toISOString() });
  write(path.join(t.legacy, "sites.json"), { sites: [site("One"), { ...site("Two"), port: 2222 }, site("Three")] });
  const sites = t.cli(["site", "list"]);
  check("sites saved since the move appear", names(sites) === "One,Three,Two", names(sites));
  check("edits since the move are followed", sites.find((s) => s.name === "Two").port === 2222, JSON.stringify(sites));
}

console.log("config: sandbox-only user (no real %APPDATA% config)");
{
  const t = sandbox();
  write(path.join(t.shadow, "sites.json"), { sites: [site("OnlyHere")] });
  check("sites from the sandboxed copy are migrated", names(t.cli(["site", "list"])) === "OnlyHere");
}

console.log("config: fresh install");
{
  const t = sandbox();
  check("no sites", t.cli(["site", "list"]).length === 0);
  check("config folder created", fs.existsSync(t.config));
}

console.log("config: COOLFTP_HOME overrides everything");
{
  const t = sandbox();
  write(path.join(t.legacy, "sites.json"), { sites: [site("Legacy")] });
  const custom = path.join(t.root, "custom");
  check("no migration into COOLFTP_HOME", t.cli(["site", "list"], { COOLFTP_HOME: custom }).length === 0);
  check("home folder untouched", !fs.existsSync(t.config));
}

console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
process.exit(failures ? 1 : 0);
