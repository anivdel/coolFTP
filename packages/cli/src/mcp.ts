import nodeFs from "node:fs";
import nodePath from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  findProjectFile,
  readJson,
  formatBytes,
  projectRemotePath,
  addIgnore,
  checkForUpdate,
  FREE_SITE_LIMIT,
  HOST_PRESETS,
  type CoolEvent,
  type DeployResult,
  type DeployRecord,
  type ProgressInfo,
  type ProjectConfig,
  type PublicSite,
  type UpdateInfo,
  type VerifyResult,
} from "@coolftp/core";
import type { Runner } from "./runner.js";
import { sandboxNote } from "./runner.js";
import { capList, compactPlan, formatDuration } from "./format.js";
import { startSetup, type SetupSession } from "./setup.js";

/** Per-file lines an agent sees before the rest collapse into a count. */
const LOG_FILE_LINES = 20;

/** What coolftp_undo would do with this deploy's backup. */
function describeUndo(b: NonNullable<DeployRecord["backup"]>): string {
  const kept = Object.keys(b.changed).length + Object.keys(b.deleted).length;
  const parts: string[] = [];
  if (kept) parts.push(`restores ${kept} previous version${kept === 1 ? "" : "s"} kept on the server`);
  if (b.added.length) parts.push(`removes ${b.added.length} added file${b.added.length === 1 ? "" : "s"}`);
  return `coolftp_undo ${parts.join(" and ") || "is available"}`;
}

/**
 * Exposes coolFTP as MCP tools. Every call asks the factory for a runner, so the desktop app
 * can be opened or closed while a session runs: calls route through it whenever it is up.
 */
/** The Claude Desktop app has no working directory of its own; its extension settings can name a project folder instead. */
const defaultCwd = () => process.env.COOLFTP_PROJECT || process.cwd();

/** Calls that move file bytes: these report live progress. */
const MOVES = new Set(["deploy", "upload", "download", "undo", "rollback"]);

/** The live file's name for a project folder; the plugin's panel derives the same one. */
export const liveFileName = (cwd: string) => cwd.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-80) + ".json";

/**
 * Live progress for the Claude Code plugin's panel. An MCP tool call answers only when it ends, so
 * while files move the server keeps `$COOLFTP_LIVE_DIR/<folder>.json` current: the files in flight
 * with their bytes so far, and the whole job's counts. The plugin sets the folder; unset, nothing is
 * written.
 */
function liveProgress(method: string, cwd: string) {
  const dir = process.env.COOLFTP_LIVE_DIR;
  if (!dir || !MOVES.has(method)) return undefined;
  const file = nodePath.join(dir, liveFileName(nodePath.resolve(cwd)));
  const active = new Map<string, { remote: string; size: number; transferred: number }>();
  let job: ProgressInfo | undefined;
  let last = "";
  let done = 0;
  let lastWrite = 0;
  let timer: NodeJS.Timeout | undefined;
  const startedAt = Date.now();
  const write = (finished = false) => {
    lastWrite = Date.now();
    const body = {
      v: 1,
      method,
      startedAt,
      at: lastWrite,
      finished,
      files: [...active.values()].slice(0, 6),
      last,
      done: job?.files ?? done,
      totalFiles: job?.totalFiles,
      bytes: job?.bytes,
      totalBytes: job?.totalBytes,
      rate: job?.rate,
      etaMs: job?.etaMs,
    };
    try {
      nodeFs.mkdirSync(dir, { recursive: true });
      nodeFs.writeFileSync(file + ".tmp", JSON.stringify(body));
      nodeFs.renameSync(file + ".tmp", file);
    } catch {
      /* progress is a nicety: never fail a transfer over it */
    }
  };
  /* At most four writes a second, and always the latest state. */
  const soon = () => {
    const wait = 250 - (Date.now() - lastWrite);
    /* Due now: write in place, since a busy transfer may not yield to a timer for a while. */
    if (wait <= 0) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      return write();
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      write();
    }, wait);
  };
  write();
  return {
    event(e: CoolEvent) {
      if (e.type === "transfer") {
        const t = e.transfer;
        if (t.status === "queued") return;
        /* A file starting or ending is news: written at once. Bytes along the way are throttled. */
        const isNew = t.status === "active" && !active.has(t.id);
        if (t.status === "active") active.set(t.id, { remote: t.remote, size: t.size, transferred: t.transferred });
        else {
          active.delete(t.id);
          if (t.status === "done") {
            done++;
            last = t.remote;
          }
        }
        if (isNew || t.status !== "active") {
          if (timer) clearTimeout(timer);
          timer = undefined;
          write();
        } else soon();
      } else if (e.type === "progress") {
        job = e.progress;
        soon();
      }
    },
    end() {
      if (timer) clearTimeout(timer);
      active.clear();
      write(true);
    },
  };
}

/** Local paths go out absolute:when a call routes through the desktop app, its working directory is its install folder. */
const localPath = (cwd: string | undefined, p: string) => nodePath.resolve(cwd || defaultCwd(), p);

export async function startMcpServer(factory: { get(): Promise<Runner> }, version: string): Promise<void> {
  const server = new McpServer({ name: "coolftp", version });

  // Looked up in the background, so no call ever waits for it. The plugin says which version it is;
  // its copy of this server updates with the plugin, not from npm.
  let update: UpdateInfo | undefined;
  let updateTold = false;
  const pluginVersion = process.env.COOLFTP_PLUGIN_VERSION;
  const updateCheck = checkForUpdate(pluginVersion ? "plugin" : "cli", pluginVersion || version, 4000)
    .then((u) => (update = u))
    .catch(() => undefined);
  /** Said once per session, with the first deploy. */
  const updateLine = () => {
    if (!update || updateTold) return [];
    updateTold = true;
    return [`NOTE for the user: coolFTP ${update.what === "plugin" ? "plugin " : ""}${update.latest} is out, this is ${update.current}. ${update.how}`];
  };

  const siteFor = async (runner: Runner, explicit?: string, cwd?: string): Promise<string> => {
    if (explicit) return explicit;
    const file = findProjectFile(cwd || defaultCwd());
    if (file) {
      const cfg = readJson<ProjectConfig>(file, { site: "" });
      if (cfg.site) return cfg.site;
    }
    const sites = await runner.run<Array<{ name: string }>>("sites", {});
    if (sites.length === 1) return sites[0].name;
    throw new Error(
      sites.length === 0
        ? "No server is saved in coolFTP yet. Call coolftp_add_site: it opens a form on the user's computer where they type their login. Never ask for a password in the chat."
        : `Several sites exist (${sites.map((s) => s.name).join(", ")}); pass site explicitly or run coolftp_init.`,
    );
  };

  /** Run a method, collecting a readable log: full detail for small jobs, a summary for big ones. */
  const call = async (method: string, args: Record<string, unknown>, project?: string) => {
    const runner = await factory.get();
    const log: string[] = [];
    let fileLines = 0;
    let lastProgress = "";
    const live = liveProgress(method, project || (typeof args.cwd === "string" ? args.cwd : defaultCwd()));
    const onEvent = (e: CoolEvent) => {
      live?.event(e);
      if (e.type === "log") log.push(`${e.level === "error" ? "ERROR: " : e.level === "warn" ? "WARNING: " : ""}${e.message}`);
      else if (e.type === "transfer" && e.transfer.status === "done") {
        fileLines++;
        if (fileLines <= LOG_FILE_LINES) log.push(`${e.transfer.direction === "upload" ? "↑" : "↓"} ${e.transfer.remote} (${formatBytes(e.transfer.size)})`);
      } else if (e.type === "transfer" && e.transfer.status === "error") log.push(`FAILED ${e.transfer.remote}: ${e.transfer.error}`);
      else if (e.type === "progress" && e.progress.done) {
        const p = e.progress;
        lastProgress = `${p.files.toLocaleString()} files, ${formatBytes(p.bytes)} in ${p.connections > 1 ? `${p.connections} connections` : "one connection"}`;
      } else if (e.type === "created") log.push(`Created folder${e.dirs.length === 1 ? "" : "s"}: ${capList(e.dirs, 10).join(", ")}${e.topLevel.length ? ` (new top-level: ${e.topLevel.join(", ")})` : ""}`);
    };
    let result;
    try {
      result = await runner.run(method, args, onEvent);
    } finally {
      live?.end();
    }
    if (fileLines > LOG_FILE_LINES) log.push(`… ${fileLines - LOG_FILE_LINES} more files${lastProgress ? ` (${lastProgress})` : ""}`);
    const warning =
      runner.mode === "hub" && runner.appVersion && runner.appVersion !== version
        ? `NOTE: the coolFTP app is ${runner.appVersion} and this MCP server is ${version}; commands run inside the app with its version.`
        : undefined;
    return { result, log: warning ? [warning, ...log] : log, runner };
  };

  const text = (obj: unknown, log: string[] = []) => ({
    content: [{ type: "text" as const, text: (log.length ? log.join("\n") + "\n\n" : "") + (typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)) }],
  });
  const fail = (err: unknown) => ({ content: [{ type: "text" as const, text: `Error: ${(err as Error)?.message || String(err)}` }], isError: true });

  const verifySummary = (v?: VerifyResult) =>
    v ? { ok: v.ok, stale: v.stale, checks: v.checks.map((c) => ({ url: c.url, status: c.status, ok: c.ok, content: c.content, error: c.error })) } : undefined;
  const recordSummary = (r?: DeployRecord) =>
    r
      ? {
          id: r.id,
          at: r.at,
          message: r.message,
          added: r.added,
          changed: r.changed,
          deleted: r.deleted,
          bytes: r.bytes,
          duration: formatDuration(r.durationMs),
          git: r.git ? `${r.git.short} on ${r.git.branch}${r.git.dirty ? " (dirty)" : ""}` : undefined,
          undoOf: r.undoOf,
          rollbackOf: r.rollbackOf,
          connections: r.connections,
          backup: r.backup ? { id: r.backup.id, files: Object.keys(r.backup.changed).length + Object.keys(r.backup.deleted).length + r.backup.added.length, bytes: r.backup.bytes } : undefined,
        }
      : undefined;
  /** Deploy-shaped results without thousands of paths: counts, folders, a few examples. */
  const compactDeploy = (r: DeployResult & { undoOf?: string; commit?: string }) => {
    const live = r.verify ? (r.verify.ok ? (r.verify.stale ? "live, but some files are still served from an old copy (cache or CDN)" : "live: every check passed") : "NOT VERIFIED: the site did not answer as expected, do not report this deploy as live") : undefined;
    return {
      site: r.site,
      remoteRoot: r.remoteRoot,
      dryRun: r.dryRun,
      live,
      record: recordSummary(r.record),
      plan: compactPlan(r.plan),
      urls: capList(r.urls, 8),
      verify: verifySummary(r.verify),
      createdDirs: r.createdDirs?.length ? capList(r.createdDirs, 10) : undefined,
      undoOf: r.undoOf,
      commit: r.commit,
      undo: r.record?.backup && !r.dryRun ? describeUndo(r.record.backup) : undefined,
    };
  };

  const siteArg = z.string().optional().describe("Site name. Defaults to the site in the nearest .coolftp.json, or the only saved site.");
  const cwdArg = z.string().optional().describe("Project directory. Defaults to the COOLFTP_PROJECT setting, else the MCP server working directory.");
  const onlyArg = z.array(z.string()).optional().describe('Only these files, folders or gitignore-style patterns of the project, e.g. ["index.html", "css", "*.svg"]. Everything else is left as it is. Omit for the whole project.');
  const pathNote = "Relative paths are relative to the project's remote directory from .coolftp.json (the same place deploy writes to), or the site root when the project has none. Paths starting with / are absolute on the server.";
  /** Site and remote path for a browsing tool, honouring the project's remoteRoot. */
  const target = async (runner: Runner, cwd: string | undefined, site: string | undefined, p: string | undefined) => {
    const s = await siteFor(runner, site, cwd);
    return { site: s, path: projectRemotePath(cwd || defaultCwd(), s, p) };
  };

  server.tool(
    "coolftp_sites",
    "List the servers saved in coolFTP (name, host, protocol, remote root). Secrets are never returned.",
    {},
    async () => {
      try {
        const { result } = await call("sites", {});
        return text(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  let form: SetupSession | undefined;

  server.tool(
    "coolftp_add_site",
    "Add a web server, or change the login of a saved one. Opens a form in the user's browser, served from their own computer, where they type the host, username and password; it tests the login, finds the folder the website is in, and saves it. You never see the password and must never ask for one in the chat. Waits about a minute; if the user needs longer the result says so, and calling this again (no arguments) picks up the same form. Pass what you already know to fill the form in.",
    {
      name: z.string().optional().describe("Name for the site, e.g. the domain. A saved site's name opens that site for editing."),
      url: z.string().optional().describe("The website's public address, e.g. https://example.com"),
      hosting: z.enum(HOST_PRESETS.map((h) => h.id) as [string, ...string[]]).optional().describe("Who hosts the site, when known. vps: the user's own server with SSH. other: not sure."),
      server: z.string().optional().describe("FTP or SSH server name, only if the user said it"),
      username: z.string().optional().describe("Only if the user said it"),
    },
    async (known) => {
      try {
        const runner = await factory.get();
        const asked = Object.values(known).some(Boolean);
        if (form && form.state().status === "closed") form = undefined;
        // Different details than the open form was started with: the user moved on to another site.
        if (form && asked && (known.name ?? form.prefill.name) !== form.prefill.name) {
          form.close();
          form = undefined;
        }
        if (!form) {
          const sites = await runner.run<PublicSite[]>("sites", {});
          const editing = known.name && sites.some((s) => s.name.toLowerCase() === known.name!.toLowerCase());
          if (!editing && sites.length >= FREE_SITE_LIMIT) {
            const license = await runner.run<{ pro: boolean; buyUrl: string }>("license", {});
            if (!license.pro) {
              return text({
                status: "not started",
                reason: `coolFTP Free covers ${FREE_SITE_LIMIT} site and ${sites.map((s) => s.name).join(", ")} ${sites.length === 1 ? "is" : "are"} saved. Pro is unlimited sites, one payment.`,
                options: [`Pro: ${license.buyUrl}, then coolftp_license with the key`, `Change the saved site instead: call this with name "${sites[0].name}"`],
              });
            }
          }
          form = await startSetup(known, async (site) => (await factory.get()).run<PublicSite>("addSite", { site }));
        }
        await form.wait(Number(process.env.COOLFTP_FORM_WAIT_MS) || 45_000);
        const { status, site, confirmed, problem } = form.state();
        if (status === "saved") {
          form = undefined;
          return text({
            status: "saved",
            site,
            webFolder: confirmed ? "confirmed: the website is served from remoteRoot" : "chosen by the user, not confirmed against the live site",
            next: "Link the project with coolftp_init, then coolftp_diff.",
          });
        }
        if (status === "closed") {
          form = undefined;
          return text({ status: "closed", note: "The form was closed without saving. Ask the user whether to open it again." });
        }
        return text({
          status: "waiting for the user",
          form: form.url,
          opened: form.opened,
          tell: `${form.opened ? "The form should be open in the user's browser." : "The browser could not be opened from here."} Give them this link in case they need it (it only works on this computer), say that the password goes in the form and not in the chat, and ask them to tell you when they are done. Then call coolftp_add_site again.`,
          ...(problem ? { lastTry: { login: "the server did not accept the username and password", address: "the server name was not found", unreachable: "the server did not answer", "plain-only": "the server only offers unencrypted FTP", hostkey: "the server's identity changed", key: "the SSH key could not be used", other: "the connection failed" }[problem] } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_ignore",
    "Never deploy these files from this project: adds gitignore-style patterns to its .coolftpignore. Use it when coolftp_diff or coolftp_deploy warns about files that do not belong on the server (its ignoreWith lists the patterns), once the user agrees. Files already on the server stay there.",
    { cwd: cwdArg, patterns: z.array(z.string()).min(1).describe('For example ["*.mp4", "/backup.sql", "notes/"]') },
    async ({ cwd, patterns }) => {
      try {
        return text(addIgnore(cwd || defaultCwd(), patterns));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_license",
    "Show the coolFTP Pro license status, or activate a Pro key the user pasted (it starts with CFP1.). Free covers one site; Pro unlocks unlimited sites. The key is checked offline and saved on this machine for the app, the CLI and this plugin.",
    { key: z.string().optional().describe("The Pro key from the license email, to activate it. Omit to just show the status.") },
    async ({ key }) => {
      try {
        const { result } = await call(key ? "activateLicense" : "license", key ? { key } : {});
        const s = result as { pro: boolean; installed: boolean; reason?: string; license?: { email: string; updatesUntil: string; seats: number }; buyUrl: string };
        return text(
          s.pro && s.license
            ? { plan: "Pro", activated: Boolean(key), licensedTo: s.license.email, machines: s.license.seats, sites: "unlimited", updates: "for life" }
            : { plan: "Free", sites: "1", note: s.reason, buy: s.buyUrl },
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_status",
    "Show which site the current project deploys to, whether the coolFTP desktop app is running (calls route through it when it is), and live connections.",
    { cwd: cwdArg },
    async ({ cwd }) => {
      try {
        const file = findProjectFile(cwd || defaultCwd());
        const cfg = file ? readJson<ProjectConfig>(file, { site: "" }) : null;
        const { result: connections, runner } = await call("connections", {});
        const note = runner.mode === "direct" ? sandboxNote() : undefined;
        await Promise.race([updateCheck, new Promise((r) => setTimeout(r, 1500).unref())]);
        if (update) updateTold = true;
        /** The address people know the site by, so a panel can say which site a call goes to. */
        let site: { name: string; url?: string; host?: string } | undefined;
        if (cfg?.site) {
          const { result: sites } = await call("sites", {});
          const saved = (sites as Array<{ name: string; url?: string }>).find((s) => s.name === cfg.site);
          const url = cfg.url || saved?.url;
          let host: string | undefined;
          try {
            host = url ? new URL(url).hostname : undefined;
          } catch {}
          site = { name: cfg.site, url, host };
        }
        return text({
          projectFile: file,
          config: cfg,
          site,
          app: runner.mode === "hub" ? { running: true, port: runner.hubPort, version: runner.appVersion } : { running: false },
          cli: version,
          mode: runner.mode,
          connections,
          note,
          update,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_init",
    "Link a project directory to a site by writing .coolftp.json. Do this once so later deploys need no site argument.",
    {
      cwd: cwdArg,
      site: z.string().describe("Site name to deploy this project to"),
      remoteRoot: z.string().optional().describe("Remote directory for this project, if different from the site root"),
      url: z.string().optional().describe("Public URL that remote directory is served at, e.g. https://example.com. Enables post-deploy verification with correct URLs."),
      localDir: z.string().optional().describe("Sub-directory to deploy, e.g. \"dist\""),
      build: z.string().optional().describe("Command to run before each deploy, e.g. \"npm run build\""),
      ignore: z.array(z.string()).optional().describe("Extra gitignore-style patterns"),
      keepBackups: z.number().int().min(0).optional().describe("Deploys whose previous versions stay on the server for undo (default 5, 0 disables)"),
    },
    async ({ cwd, site, remoteRoot, url, localDir, build, ignore, keepBackups }) => {
      try {
        const config: ProjectConfig = { site };
        if (remoteRoot) config.remoteRoot = remoteRoot;
        if (url) config.url = url.replace(/\/+$/, "");
        if (localDir) config.localDir = localDir;
        if (build) config.build = build;
        if (ignore?.length) config.ignore = ignore;
        if (keepBackups !== undefined) config.keepBackups = keepBackups;
        const { result } = await call("init", { cwd: cwd || defaultCwd(), config });
        return text({ file: result, config });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_diff",
    "Preview a deploy: which files would be added, changed or are stale on the server, plus warnings about files that look private or unexpected, and files someone changed on the server. Uploads nothing. Long lists are summarised by folder.",
    { cwd: cwdArg, site: siteArg, only: onlyArg, force: z.boolean().optional().describe("Compare as if nothing had been deployed") },
    async ({ cwd, site, only, force }) => {
      try {
        const { result, log } = await call("diff", { cwd: cwd || defaultCwd(), site, force, only });
        const r = result as { plan: DeployResult["plan"]; remoteRoot: string; site: { name: string } };
        return text({ site: r.site.name, remoteRoot: r.remoteRoot, plan: compactPlan(r.plan) }, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_deploy",
    "Upload the project's changed files to its web server, or only some of them with only. Runs the configured build first. Use dryRun to preview, delete to remove stale remote files, commit to git-commit before deploying. The result says whether the site verified as live; only call it live when verify.ok is true. Previous versions of changed files stay on the server so coolftp_undo can revert. New files that look private, or that are large and ignored by git, hold the deploy: nothing is sent until they are ignored (coolftp_ignore), left out (only), or the user says yes (confirm).",
    {
      cwd: cwdArg,
      site: siteArg,
      only: onlyArg,
      confirm: z.boolean().optional().describe("Send the files a previous call held back. Only after showing the user which files, and their yes."),
      message: z.string().optional().describe("Short note stored with the deploy (and used as the commit message with commit=true)"),
      dryRun: z.boolean().optional(),
      delete: z.boolean().optional().describe("Delete remote files that no longer exist locally"),
      force: z.boolean().optional().describe("Re-upload every file"),
      commit: z.boolean().optional().describe("git add -A && git commit before deploying"),
      skipBuild: z.boolean().optional(),
      deleteUntracked: z.boolean().optional().describe("Only with delete on a first deploy: also remove remote files coolFTP never uploaded. Ask the user before setting this."),
    },
    async ({ cwd, site, only, confirm, message, dryRun, delete: del, force, commit, skipBuild, deleteUntracked }) => {
      try {
        const { result, log } = await call("deploy", { cwd: cwd || defaultCwd(), options: { site, only, confirm, message, dryRun, delete: del, force, commit, skipBuild, deleteUntracked } });
        return text(compactDeploy(result as DeployResult), [...updateLine(), ...log]);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_undo",
    "Put back the previous versions the last deploy set aside on the server: overwritten files are restored, files it added are removed, files it deleted come back. Needs no git. Use dryRun to see what it would do. The coolFTP app asks the user to approve when it is open.",
    {
      cwd: cwdArg,
      site: siteArg,
      to: z.string().optional().describe("Deploy id from coolftp_history to undo instead of the latest (only if no later deploy touched its files)"),
      dryRun: z.boolean().optional().describe("Report what would be restored and removed without changing the server"),
      message: z.string().optional(),
    },
    async ({ cwd, site, to, dryRun, message }) => {
      try {
        const { result, log } = await call("undo", { cwd: cwd || defaultCwd(), site, to, dryRun, message });
        return text(compactDeploy(result as DeployResult & { undoOf: string }), log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_verify",
    "Fetch the project's public URL and the files of the last deploy (or the given paths) and report status codes, plus whether static files are being served with the local bytes. Deploys nothing.",
    { cwd: cwdArg, site: siteArg, paths: z.array(z.string()).optional().describe("Paths relative to the project's remote directory to check instead of the last deploy's files") },
    async ({ cwd, site, paths }) => {
      try {
        const { result, log } = await call("verify", { cwd: cwd || defaultCwd(), site, paths });
        const r = result as VerifyResult & { urls: string[] };
        return text({ live: r.ok ? (r.stale ? "live, but some files are still served from an old copy" : "live") : "NOT LIVE: a check failed", ...verifySummary(r) }, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_rollback",
    "Put the server back to an earlier deploy's git commit. With no target, restores the previous commit that was live for this project. Requires git; for a quick revert of the last deploy without git use coolftp_undo. The coolFTP app asks the user to approve when it is open.",
    {
      cwd: cwdArg,
      site: siteArg,
      to: z.string().optional().describe("Commit hash, branch, tag, or a deploy id from coolftp_history"),
      build: z.boolean().optional().describe("Run the project build command inside the checkout before deploying"),
      message: z.string().optional(),
    },
    async ({ cwd, site, to, build, message }) => {
      try {
        const { result, log } = await call("rollback", { cwd: cwd || defaultCwd(), site, to, build, message });
        return text(compactDeploy(result as DeployResult & { commit: string }), log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_history",
    "Recent deploys for a site, newest first, with git commit, which agent did it, whether the live checks passed, and whether it can be undone.",
    { site: siteArg, limit: z.number().int().min(1).max(100).optional() },
    async ({ site, limit }) => {
      try {
        const runner = await factory.get();
        const s = await siteFor(runner, site);
        const { result } = await call("history", { site: s, limit: limit ?? 15 });
        const list = (result as Array<DeployRecord & { project?: string }>).map((d) => ({
          ...recordSummary(d),
          agent: d.agent,
          project: d.project,
          live: d.verify ? (d.verify.ok ? (d.verify.stale ? "stale" : "live") : "failed") : undefined,
          undoable: Boolean(d.backup),
          files: capList(d.files, 10),
        }));
        return text(list);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_ls",
    `List a remote directory. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string().optional().describe("Remote directory; defaults to the project's remote directory") },
    async ({ cwd, site, path }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result } = await call("ls", { site: s, path: rp });
        const r = result as { path: string; entries: Array<{ name: string; type: string; size: number; mtime: number }> };
        const lines = r.entries.map((e) => `${e.type === "dir" ? "d" : e.type === "link" ? "l" : "-"} ${String(e.size).padStart(10)}  ${e.mtime ? new Date(e.mtime).toISOString().slice(0, 16) : "                "}  ${e.name}${e.type === "dir" ? "/" : ""}`);
        return text(`${s}:${r.path}\n${lines.join("\n") || "(empty)"}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_stat",
    `Check whether a remote path exists and get its type, size and date, without downloading it. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string() },
    async ({ cwd, site, path }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result } = await call("stat", { site: s, path: rp });
        return text(result ? { exists: true, site: s, ...(result as object) } : { exists: false, site: s, path: rp });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_read",
    `Read a text file from the server (up to 512 KB). ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string() },
    async ({ cwd, site, path }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result } = await call("read", { site: s, path: rp });
        const r = result as { path: string; content: string; truncated: boolean };
        return text(`${r.path}${r.truncated ? " (truncated)" : ""}\n\n${r.content}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_write",
    `Write text content to a file on the server, creating parent directories. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string(), content: z.string() },
    async ({ cwd, site, path, content }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result, log } = await call("write", { site: s, path: rp, content });
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_upload",
    `Upload a local file or directory to a remote path. The server confirms each file's size afterwards, and files inside the project's remote directory are recorded in the deploy manifest so the next deploy does not send them again. To put some of a project's own files live, prefer coolftp_deploy with only: it keeps the previous versions for undo and checks the live site. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, local: z.string().describe("Absolute or cwd-relative local path"), remote: z.string().optional().describe("Remote path; defaults to the project's remote directory") },
    async ({ cwd, site, local, remote }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, remote);
        const { result, log } = await call("upload", { site: s, local: localPath(cwd, local), remote: rp ?? "", cwd: cwd || defaultCwd() });
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_download",
    `Download a remote file or directory to a local path. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, remote: z.string(), local: z.string().describe("Local destination; defaults to the current directory") },
    async ({ cwd, site, remote, local }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, remote);
        const { result, log } = await call("download", { site: s, remote: rp, local: localPath(cwd, local || ".") }, cwd);
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_mkdir",
    `Create a remote directory (and parents). ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string() },
    async ({ cwd, site, path }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result, log } = await call("mkdir", { site: s, path: rp });
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_delete",
    `Delete a remote file or directory. Refuses to delete the site root. The coolFTP app asks the user to approve when it is open. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, path: z.string() },
    async ({ cwd, site, path }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rp } = await target(runner, cwd, site, path);
        const { result, log } = await call("remove", { site: s, path: rp });
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.tool(
    "coolftp_rename",
    `Rename or move a remote path. ${pathNote}`,
    { cwd: cwdArg, site: siteArg, from: z.string(), to: z.string() },
    async ({ cwd, site, from, to }) => {
      try {
        const runner = await factory.get();
        const { site: s, path: rf } = await target(runner, cwd, site, from);
        const rt = projectRemotePath(cwd || defaultCwd(), s, to);
        const { result, log } = await call("rename", { site: s, from: rf, to: rt });
        return text(result, log);
      } catch (e) {
        return fail(e);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
