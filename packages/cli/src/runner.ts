import fs from "node:fs";
import path from "node:path";
import { CoolFtp, Events, isOlder, reviewPlan, stopMessage, configDir, dispatch, legacyConfigDir, sandboxShadowDirs, shortId, type CoolEvent, type DiffResult, type EventMeta } from "@coolftp/core";

export type OnEvent = (event: CoolEvent, meta: EventMeta) => void;

export interface Runner {
  mode: "hub" | "direct";
  /** Port of the desktop app hub when mode === "hub". */
  hubPort?: number;
  /** Version the desktop app reported when mode === "hub". */
  appVersion?: string;
  run<T = any>(method: string, args: Record<string, unknown>, onEvent?: OnEvent): Promise<T>;
  close(): Promise<void>;
}

export interface HubInfo {
  port: number;
  token: string;
  pid: number;
  startedAt: string;
}

export function hubFile(): string {
  return path.join(configDir(), "hub.json");
}

/** The app's hub file, or the one a coolFTP app up to 0.1.4 writes under %APPDATA%. */
export function readHubInfo(): HubInfo | null {
  const legacy = legacyConfigDir();
  for (const file of [hubFile(), ...(legacy ? [path.join(legacy, "hub.json")] : [])]) {
    try {
      const info = JSON.parse(fs.readFileSync(file, "utf8")) as HubInfo;
      if (info.port && info.token) return info;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

async function pingHub(info: HubInfo): Promise<{ version?: string } | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 700);
    const res = await fetch(`http://127.0.0.1:${info.port}/ping`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { version?: string };
    return { version: body.version };
  } catch {
    return null;
  }
}

/**
 * Prefer routing through the running desktop app (so the user sees agent activity live,
 * and connections are shared). Fall back to running the core in-process.
 */
export async function createRunner(opts: { agent: string; direct?: boolean; direct_cf?: CoolFtp }): Promise<Runner> {
  const info = opts.direct ? null : readHubInfo();
  if (info) {
    const pong = await pingHub(info);
    if (pong) return hubRunner(info, opts.agent, pong.version, opts.direct_cf);
  }
  return directRunner(opts.agent, opts.direct_cf);
}

/**
 * Long-lived callers (the MCP server) must not decide hub-or-direct once at startup: the app
 * gets opened and closed while a session runs. This re-checks the hub on every call, with a
 * short cache so a burst of calls does not ping it repeatedly, and keeps one in-process core
 * for direct mode so its connections are reused.
 */
export function runnerFactory(opts: { agent: string; direct?: boolean }): { get(): Promise<Runner>; close(): Promise<void> } {
  const cf = new CoolFtp();
  let cached: { runner: Runner; at: number } | null = null;
  return {
    async get() {
      const now = Date.now();
      if (cached && now - cached.at < 3000) return cached.runner;
      const runner = await createRunner({ agent: opts.agent, direct: opts.direct, direct_cf: cf });
      cached = { runner, at: now };
      return runner;
    },
    close: () => cf.close(),
  };
}

function directRunner(agent: string, cf = new CoolFtp()): Runner {
  return {
    mode: "direct",
    async run(method, args, onEvent) {
      const events = new Events({ agent, op: shortId() });
      if (onEvent) events.on(onEvent);
      return dispatch(cf, method, args, events) as Promise<any>;
    },
    close: () => cf.close(),
  };
}

/** The app version that knows about partial deploys and the upload review. */
const REVIEW_SINCE = "0.3.0";

/**
 * An older app ignores options it does not know, and a deploy of one file would become a deploy of
 * everything. Those calls run in this process instead; a delete still needs the app's approval, so
 * that combination is refused.
 */
function tooNewForApp(method: string, args: Record<string, any>, appVersion?: string): boolean {
  if (appVersion && !isOlder(appVersion, REVIEW_SINCE)) return false;
  const only = method === "diff" ? args.only : method === "deploy" ? args.options?.only : undefined;
  if (!only?.length) return false;
  if (method === "deploy" && args.options?.delete && !args.options?.dryRun) {
    throw new Error(`The coolFTP app that is open${appVersion ? ` (${appVersion})` : ""} cannot delete chosen files only. Update it from https://coolftp.com, or close it, and run this again. Nothing was changed.`);
  }
  return true;
}

function hubRunner(info: HubInfo, agent: string, appVersion?: string, shared?: CoolFtp): Runner {
  let own: Runner | undefined;
  const reviews = Boolean(appVersion) && !isOlder(appVersion!, REVIEW_SINCE);
  const runner: Runner = {
    mode: "hub",
    hubPort: info.port,
    appVersion,
    async run(method, args, onEvent) {
      if (tooNewForApp(method, args, appVersion)) {
        own ??= directRunner(agent, shared);
        return own.run(method, args, onEvent);
      }
      // An older app deploys without looking at what goes up, so look here first.
      const options = (args.options ?? {}) as Record<string, any>;
      if (!reviews && method === "deploy" && !options.confirm && !options.dryRun) {
        const d = await send<DiffResult>("diff", { cwd: args.cwd, site: options.site, force: options.force });
        const stop = stopMessage(reviewPlan(d.plan, d.local, d.project));
        if (stop) throw new Error(stop);
      }
      const result = await send<any>(method, args, onEvent);
      if (!reviews && method === "diff" && result?.plan && result.local && result.project) {
        const warnings = reviewPlan(result.plan, result.local, result.project);
        if (warnings.length) result.plan.warnings = warnings;
      }
      return result;
    },
    close: async () => {
      if (!shared) await own?.close();
    },
  };
  return runner;

  async function send<T>(method: string, args: Record<string, unknown>, onEvent?: OnEvent): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${info.token}` },
        body: JSON.stringify({ method, args, agent }),
      });
    } catch (err) {
      throw new Error(`The coolFTP app stopped answering on port ${info.port} (${(err as Error)?.message || String(err)}). Run the command again; it will fall back to a direct connection if the app is closed.`);
    }
    if (!res.ok || !res.body) throw new Error(`coolFTP app returned HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: unknown;
    let error: string | undefined;
    let finished = false;
    const handle = (line: string) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.event && onEvent) onEvent(msg.event, msg.meta);
      if ("result" in msg) {
        result = msg.result;
        finished = true;
      }
      if (msg.error) {
        error = msg.error;
        finished = true;
      }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        handle(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    if (buffer.trim()) handle(buffer);
    if (error) throw new Error(error);
    if (!finished) throw new Error("coolFTP app closed the connection before finishing");
    return result as T;
  }
}

/** Best-effort detection of which coding agent is driving us. */
export function detectAgent(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.COOLFTP_AGENT) return process.env.COOLFTP_AGENT;
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (process.env.CURSOR_TRACE_ID || process.env.CURSOR_AGENT) return "cursor";
  if (process.env.CODEX_SANDBOX || process.env.OPENAI_CODEX) return "codex";
  if (process.env.GEMINI_CLI) return "gemini-cli";
  if (process.env.AIDER_MODEL) return "aider";
  if (process.env.TERM_PROGRAM === "vscode" && process.env.GITHUB_COPILOT_AGENT) return "copilot";
  return "cli";
}

/**
 * Up to 0.1.4 coolFTP kept its config in %APPDATA%, which packaged apps (the Claude desktop app
 * is one) redirect into their own LocalCache folder. The config now lives in the home folder and
 * the first run moves those sandboxed copies aside. One that exists now was written since, by an
 * older coolFTP running inside a package. Sites it saves are picked up, but it should be updated.
 */
export function sandboxNote(): string | undefined {
  if (process.platform !== "win32" || process.env.COOLFTP_HOME) return undefined;
  for (const dir of sandboxShadowDirs()) {
    if (fs.existsSync(path.join(dir, "sites.json"))) {
      return `An older coolFTP is still saving to ${dir}. Sites added there are copied into ${configDir()}, which is the folder this version uses. Update the older coolFTP app, CLI or plugin so they share it.`;
    }
  }
  return undefined;
}
