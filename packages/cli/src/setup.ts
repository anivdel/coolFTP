import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  ConnectError,
  HOST_PRESETS,
  KEEP_SECRET,
  getSite,
  loadSites,
  normaliseSite,
  probeServer,
  type ProbeResult,
  type Protocol,
  type PublicSite,
  type ServerDetails,
  type Site,
} from "@coolftp/core";
import { setupPage } from "./setup-page.js";

/** What the caller already knows. There is no password here on purpose: only the form takes one. */
export interface SetupPrefill {
  name?: string;
  url?: string;
  /** A HOST_PRESETS id. */
  hosting?: string;
  server?: string;
  username?: string;
}

export type SaveSite = (site: Site) => Promise<PublicSite>;

export interface SetupSession {
  readonly url: string;
  /** The browser was asked to open the page (it may still not have, on a remote machine). */
  readonly opened: boolean;
  readonly prefill: SetupPrefill;
  state(): { status: "open" | "saved" | "closed"; site?: PublicSite; confirmed?: boolean; problem?: string };
  /** Resolves when the person saved or closed the form, or after ms, whichever is first. */
  wait(ms: number): Promise<void>;
  close(): void;
}

const EXPIRES_MS = 30 * 60_000;
const MAX_BODY = 64 * 1024;

/** Details for a site being added or edited, with the saved password when it may be reused. */
export function withSavedSecrets(details: ServerDetails, name: string | undefined): { details: ServerDetails; reused: boolean } {
  if (details.password || details.privateKeyPath || !name) return { details, reused: false };
  if (!loadSites().some((s) => s.name.toLowerCase() === name.toLowerCase())) return { details, reused: false };
  const saved = getSite(name);
  // Only for the same login on the same server: a saved password never goes anywhere new.
  if (!saved.password || saved.host.toLowerCase() !== details.host.trim().toLowerCase() || saved.username !== details.username.trim()) return { details, reused: false };
  return { details: { ...details, password: saved.password }, reused: true };
}

/** The site to save once the person picked a folder. Editing keeps what the form does not ask about. */
export function siteFrom(name: string, folder: string, details: ServerDetails, probe: ProbeResult, reused: boolean): Site {
  const before = loadSites().find((s) => s.name.toLowerCase() === name.toLowerCase());
  const { password: _p, passphrase: _pp, ...rest } = before ?? ({} as Site);
  return normaliseSite({
    ...rest,
    name,
    host: probe.host,
    port: probe.port,
    protocol: probe.protocol,
    username: details.username,
    password: reused ? KEEP_SECRET : details.password || undefined,
    privateKeyPath: details.privateKeyPath || undefined,
    passphrase: details.passphrase || undefined,
    remoteRoot: folder,
    url: details.url || before?.url,
  });
}

/** "https://www.example.com/x" to "example.com": a name people recognise. */
export function siteNameFrom(url: string | undefined, host: string): string {
  try {
    if (url?.trim()) return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    /* not an address */
  }
  return host.replace(/^(ftp|sftp|ssh)\./, "");
}

export function openBrowser(url: string): boolean {
  if (process.env.COOLFTP_NO_BROWSER || process.env.SSH_CONNECTION) return false;
  const [cmd, args] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * A small page on this computer where a person adds their server. It exists so that a password
 * never has to go through a chat or a command line: it is typed into the page, tried against the
 * server from here, and saved here. Whoever asked for the form only learns the site's name, host
 * and folder.
 */
export async function startSetup(prefill: SetupPrefill, save: SaveSite): Promise<SetupSession> {
  const token = crypto.randomBytes(24).toString("base64url");
  const nonce = crypto.randomBytes(16).toString("base64");
  const editing = prefill.name ? loadSites().find((s) => s.name.toLowerCase() === prefill.name!.toLowerCase()) : undefined;

  let status: "open" | "saved" | "closed" = "open";
  let saved: PublicSite | undefined;
  let confirmed = false;
  let problem: string | undefined;
  let notes: string[] = [];
  let busy = false;
  let tested: { details: ServerDetails; probe: ProbeResult; reused: boolean } | undefined;
  const waiting = new Set<() => void>();
  const settle = () => {
    for (const w of waiting) w();
    waiting.clear();
  };

  const start = {
    presets: HOST_PRESETS.map(({ tries: _t, ...p }) => p),
    editing: editing?.name,
    encrypted: process.platform === "win32",
    values: {
      name: editing?.name ?? prefill.name ?? "",
      url: prefill.url ?? editing?.url ?? "",
      hosting: prefill.hosting ?? (editing ? "other" : ""),
      server: prefill.server ?? editing?.host ?? "",
      username: prefill.username ?? editing?.username ?? "",
      key: editing?.privateKeyPath ?? "",
      protocol: editing ? editing.protocol : "",
      port: editing ? String(editing.port) : "",
      folder: editing?.remoteRoot ?? "",
      hasPassword: Boolean(editing?.password),
    },
  };

  const text = (v: unknown, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const connect = async (b: Record<string, unknown>) => {
    if (busy) return { error: "Still trying the last details. One moment." };
    busy = true;
    notes = [];
    tested = undefined;
    try {
      const typed: ServerDetails = {
        host: text(b.server),
        username: text(b.username),
        // Not trimmed: a password may start or end with a space.
        password: typeof b.password === "string" && b.password ? b.password.slice(0, 1000) : undefined,
        privateKeyPath: text(b.key) || undefined,
        passphrase: typeof b.passphrase === "string" && b.passphrase ? b.passphrase.slice(0, 1000) : undefined,
        preset: text(b.hosting) || undefined,
        protocol: (["sftp", "ftps", "ftp"] as const).find((p) => p === b.protocol) as Protocol | undefined,
        port: Number(b.port) > 0 && Number(b.port) < 65536 ? Number(b.port) : undefined,
        url: text(b.url) || undefined,
        allowPlainFtp: b.allowPlain === true,
      };
      const { details, reused } = withSavedSecrets(typed, editing?.name);
      if (!details.password && !details.privateKeyPath && details.preset !== "vps") return { error: "Type the password for this account, or choose an SSH key under More options.", problem: "login" };
      const probe = await probeServer(details, (m) => notes.push(m));
      tested = { details, probe, reused };
      problem = undefined;
      return { ok: true, protocol: probe.protocol, port: probe.port, host: probe.host, home: probe.home, folders: probe.folders, name: start.values.name || siteNameFrom(details.url, probe.host) };
    } catch (err) {
      problem = err instanceof ConnectError ? err.problem : "other";
      return { error: (err as Error)?.message || String(err), problem };
    } finally {
      busy = false;
    }
  };

  const store = async (b: Record<string, unknown>) => {
    if (!tested) return { error: "Connect first." };
    const name = text(b.name, 80);
    const folder = text(b.folder);
    if (!name) return { error: "Give the site a name." };
    if (!folder.startsWith("/") && !folder.startsWith("~")) return { error: "The folder has to start with /, for example /public_html." };
    if (name.toLowerCase() !== editing?.name.toLowerCase() && loadSites().some((s) => s.name.toLowerCase() === name.toLowerCase())) return { error: `You already have a site called ${name}. Pick another name.` };
    try {
      saved = await save(siteFrom(name, folder, tested.details, tested.probe, tested.reused));
    } catch (err) {
      return { error: (err as Error)?.message || String(err) };
    }
    confirmed = Boolean(tested.probe.folders.find((f) => f.path === saved!.remoteRoot)?.confirmed);
    tested = undefined;
    status = "saved";
    return { ok: true, name: saved.name };
  };

  const server = http.createServer((req, res) => {
    const port = (server.address() as { port: number } | null)?.port;
    const origin = `http://127.0.0.1:${port}`;
    const send = (code: number, type: string, body: string) => {
      res.writeHead(code, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
      });
      res.end(body);
    };
    const json = (body: unknown, code = 200) => send(code, "application/json", JSON.stringify(body));
    // Another website open in the browser must not reach this: it cannot know the token, and a
    // name that was pointed at 127.0.0.1 fails the host check.
    const [, given, action = ""] = (req.url ?? "/").split("?")[0].split("/");
    const okToken = given?.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!okToken || req.headers.host !== `127.0.0.1:${port}`) return send(404, "text/plain", "Not found");
    if (req.method === "GET" && !action) return send(200, "text/html", setupPage(nonce, start));
    if (req.method === "GET" && action === "notes") return json({ notes });
    if (req.method !== "POST" || !["connect", "save", "cancel"].includes(action)) return send(404, "text/plain", "Not found");
    if (req.headers.origin !== origin || !/^application\/json/.test(req.headers["content-type"] ?? "")) return send(403, "text/plain", "Forbidden");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return json({ error: "Bad request" }, 400);
      }
      if (status !== "open") return json({ error: "This form is finished. You can close the tab." });
      if (action === "cancel") {
        json({ ok: true });
        return finish();
      }
      void (action === "connect" ? connect(body) : store(body)).then((r) => {
        // The caller may exit as soon as it hears the site is saved, so the page gets its answer first.
        if (status === "saved") res.once("close", settle).once("finish", () => setTimeout(finish, 300));
        json(r);
      });
    });
  });
  const finish = () => {
    if (status === "open") status = "closed";
    tested = undefined;
    server.close();
    server.closeAllConnections?.();
    clearTimeout(expiry);
    settle();
  };
  const expiry = setTimeout(finish, EXPIRES_MS);
  expiry.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  // The form must not keep an MCP server alive after its session ended.
  server.unref();

  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/${token}`;
  return {
    url,
    opened: openBrowser(url),
    prefill,
    state: () => ({ status, site: saved, confirmed: status === "saved" ? confirmed : undefined, problem }),
    wait: (ms) =>
      status !== "open"
        ? Promise.resolve()
        : new Promise((resolve) => {
            const timer = setTimeout(done, ms);
            function done() {
              clearTimeout(timer);
              waiting.delete(done);
              resolve();
            }
            waiting.add(done);
          }),
    close: finish,
  };
}
