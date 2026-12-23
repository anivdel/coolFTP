import net from "node:net";
import { Client as FtpClient } from "basic-ftp";
import { createTransport } from "./connections.js";
import { hostPreset } from "./hosts.js";
import { rjoin } from "./paths.js";
import { normaliseSite } from "./sites.js";
import type { Protocol, RemoteEntry, Site, Transport } from "./types.js";

/** What a person knows about their hosting. Everything else is worked out by trying it. */
export interface ServerDetails {
  host: string;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  /** A HOST_PRESETS id: decides what is tried first. */
  preset?: string;
  /** Set both to skip the search. */
  protocol?: Protocol;
  port?: number;
  /** The site's public address; used to find and confirm the folder it is served from. */
  url?: string;
  /** The person accepted a connection that sends their password unencrypted. */
  allowPlainFtp?: boolean;
}

export interface WebFolder {
  path: string;
  entries: number;
  /** It holds an index page. */
  index: boolean;
  /** true: the public address really serves files from this folder. */
  confirmed: boolean;
}

export interface ProbeResult {
  host: string;
  protocol: Protocol;
  port: number;
  home: string;
  /** Likely web folders, best first. Empty when nothing looked like one. */
  folders: WebFolder[];
}

export type ConnectProblem = "address" | "unreachable" | "login" | "plain-only" | "hostkey" | "key" | "other";

/** A failed connection in words for the person who typed the details, never including the password. */
export class ConnectError extends Error {
  constructor(
    readonly problem: ConnectProblem,
    message: string,
  ) {
    super(message);
  }
}

const PORT_WAIT_MS = 6000;
const FETCH_WAIT_MS = 6000;
const MAX_LOOKS = 24;

/** "ftps://ftp.example.com:2121/public_html" as people paste it: the server name, and a port if it had one. */
export function parseHost(input: string): { host: string; port?: number; protocol?: Protocol } {
  let s = input.trim();
  const scheme = /^([a-z]+):\/\//i.exec(s)?.[1]?.toLowerCase();
  s = s.replace(/^[a-z]+:\/\//i, "").replace(/[/?#].*$/, "").replace(/^[^@]*@/, "").trim();
  let port: number | undefined;
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(s);
  if (m) {
    s = m[1];
    port = Number(m[2]);
  }
  const protocol = scheme === "sftp" || scheme === "ftps" ? scheme : undefined;
  return { host: s.replace(/^\[|\]$/g, "").toLowerCase(), port: scheme === "http" || scheme === "https" ? undefined : port, protocol };
}

const domainOf = (url?: string) => {
  try {
    return url?.trim() ? new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, "") : undefined;
  } catch {
    return undefined;
  }
};

/** Does anything listen there? "dns" when the name does not exist at all. */
function knock(host: string, port: number): Promise<"open" | "closed" | "dns"> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const end = (r: "open" | "closed" | "dns") => {
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(PORT_WAIT_MS, () => end("closed"));
    socket.once("connect", () => end("open"));
    socket.once("error", (err: NodeJS.ErrnoException) => end(err.code === "ENOTFOUND" || err.code === "EAI_AGAIN" ? "dns" : "closed"));
  });
}

/** Asked before any username or password is sent. */
async function offersTls(host: string, port: number): Promise<boolean> {
  const client = new FtpClient(PORT_WAIT_MS * 2);
  try {
    await client.connect(host, port);
    await client.useTLS({ rejectUnauthorized: false });
    return true;
  } catch {
    return false;
  } finally {
    client.close();
  }
}

function describe(err: unknown, details: ServerDetails): ConnectError {
  if (err instanceof ConnectError) return err;
  const e = err as { message?: string; code?: unknown };
  let raw = String(e?.message || err);
  for (const secret of [details.password, details.passphrase]) if (secret && secret.length > 2) raw = raw.split(secret).join("***");
  if (/^HOST KEY CHANGED/.test(raw)) {
    return new ConnectError("hostkey", `The identity of ${details.host} is not the one recorded earlier. If your host moved or rebuilt the server, run "coolftp site trust ${details.host}" in a terminal and try again. If not, stop here: someone may be intercepting the connection.`);
  }
  if (/passphrase|Cannot parse privateKey|encrypted.*key/i.test(raw)) return new ConnectError("key", `The SSH key could not be used: ${raw}`);
  if (e?.code === 530 || /authentication methods failed|login (incorrect|failed)|not logged in|authentication failed|access denied/i.test(raw)) {
    return new ConnectError("login", `${details.host} answered, but did not accept that username and password. Check them in your host's control panel, or set a new password there. Some hosts want the full username, such as name@your-domain.com.`);
  }
  return new ConnectError("other", raw);
}

/**
 * Connect with details that are not saved yet: try the likely ways in, log in, and look for the
 * folder the website is served from. Reads only; nothing on the server changes.
 */
export async function probeServer(details: ServerDetails, note: (message: string) => void = () => undefined): Promise<ProbeResult> {
  const parsed = parseHost(details.host);
  const host = parsed.host;
  if (!host || /\s/.test(host)) throw new ConnectError("address", "Type the server name your host gave you, for example ftp.example.com.");
  if (!details.username.trim()) throw new ConnectError("address", "Type the username your host gave you.");
  const d: ServerDetails = { ...details, host, username: details.username.trim() };
  const protocol = details.protocol ?? parsed.protocol;
  const port = details.port || parsed.port;

  let tries = protocol
    ? [{ protocol, port: port ?? (protocol === "sftp" ? 22 : 21) }]
    : (hostPreset(details.preset) ?? hostPreset("other")!).tries.map((t) => ({ ...t }));
  if (!protocol && port) tries = port === 21 ? [{ protocol: "ftps", port }] : [{ protocol: "sftp", port }, { protocol: "ftps", port }];
  // An SSH key only works over SFTP.
  if (d.privateKeyPath && !d.password && !protocol) tries = tries.filter((t) => t.protocol === "sftp").length ? tries.filter((t) => t.protocol === "sftp") : [{ protocol: "sftp", port: port ?? 22 }];

  const failures: ConnectError[] = [];
  let answered = 0;
  for (const way of tries) {
    const label = `${way.protocol === "sftp" ? "SFTP" : way.protocol === "ftps" ? "FTP with encryption" : "FTP"} on port ${way.port}`;
    const door = await knock(host, way.port);
    if (door === "dns") throw new ConnectError("address", `There is no server called ${host}. Check the spelling, or copy it again from your host's control panel.`);
    if (door === "closed") {
      note(`${label}: no answer`);
      continue;
    }
    answered++;
    let use = way.protocol;
    if (use === "ftps" && !(await offersTls(host, way.port))) {
      if (!d.allowPlainFtp) {
        note(`${label}: the server does not offer encryption`);
        failures.push(new ConnectError("plain-only", `${host} only offers plain FTP, which sends your password unencrypted. SFTP or FTPS is safer if your host has it.`));
        continue;
      }
      use = "ftp";
    }
    const site = normaliseSite({ name: host, host, port: way.port, protocol: use, username: d.username, password: d.password, privateKeyPath: d.privateKeyPath, passphrase: d.passphrase, remoteRoot: "/" });
    const t = createTransport(site);
    try {
      note(`${label}: logging in`);
      await t.connect();
      const { home, folders } = await findWebFolders(t, d.url, note);
      return { host, protocol: use, port: way.port, home, folders };
    } catch (err) {
      const problem = describe(err, d);
      note(`${label}: ${problem.problem === "login" ? "login not accepted" : problem.message}`);
      failures.push(problem);
      if (problem.problem === "hostkey") break;
    } finally {
      await t.close().catch(() => undefined);
    }
  }
  if (!answered) {
    throw new ConnectError("unreachable", `${host} did not answer on ${tries.map((t) => `port ${t.port}`).join(" or ")}. Check the server name. Some hosts also need FTP or SSH access turned on first, or your network may block it.`);
  }
  // The most useful thing to say, not the last thing that happened.
  for (const kind of ["hostkey", "key", "login", "plain-only"] as const) {
    const hit = failures.find((f) => f.problem === kind);
    if (hit) throw hit;
  }
  throw failures[failures.length - 1] ?? new ConnectError("other", `Could not connect to ${host}.`);
}

const INDEX = /^(index|default|home)\.(html?|php|aspx?)$/i;
const DOMAIN_LIKE = /^(?!\.)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** Folder names hosts serve from, best first. */
const WEB_NAMES: Array<[string, number]> = [["public_html", 40], ["httpdocs", 38], ["htdocs", 38], ["www", 30], ["html", 28], ["web", 20], ["webroot", 20], ["public", 15]];

/** Folders under the login that look like a website, best first. With a url, the one it is served from is confirmed by fetching. */
export async function findWebFolders(t: Transport, url?: string, note: (message: string) => void = () => undefined): Promise<{ home: string; folders: WebFolder[] }> {
  const home = ((await t.realpath(".").catch(() => "/")) || "/").replace(/\\/g, "/");
  const domain = domainOf(url);
  const seen = new Map<string, { folder: WebFolder; score: number; list: RemoteEntry[] }>();
  let looks = 0;
  const isDir = (e: RemoteEntry) => e.type !== "file";
  const look = async (dir: string, score: number): Promise<RemoteEntry[]> => {
    const had = seen.get(dir);
    if (had) {
      had.score = Math.max(had.score, score + (had.folder.index ? 5 : 0));
      return had.list;
    }
    if (looks++ >= MAX_LOOKS) return [];
    const list = await t.list(dir).catch(() => null);
    if (!list) return [];
    const index = list.some((e) => e.type === "file" && INDEX.test(e.name));
    seen.set(dir, { folder: { path: dir, entries: list.length, index, confirmed: false }, score: score + (index ? 5 : 0), list });
    return list;
  };
  const ofDomain = (name: string) => Boolean(domain) && name.toLowerCase().replace(/^www\./, "") === domain;

  // The one listing that has to work: a login that cannot list is not usable for deploys.
  const top = await t.list(home);
  const dirs = new Map(top.filter(isDir).map((e) => [e.name, e]));
  for (const [name, score] of WEB_NAMES) {
    const e = dirs.get(name);
    // On cPanel "www" is a link to public_html.
    if (!e || (e.type === "link" && name === "www" && dirs.has("public_html"))) continue;
    const inside = await look(rjoin(home, name), score);
    for (const sub of inside) if (isDir(sub) && ofDomain(sub.name)) await look(rjoin(home, name, sub.name), 60);
  }
  if (dirs.has("domains")) {
    // Hostinger and DirectAdmin: domains/example.com/public_html
    const names = (await t.list(rjoin(home, "domains")).catch(() => [] as RemoteEntry[])).filter((e) => isDir(e) && DOMAIN_LIKE.test(e.name));
    names.sort((a, b) => Number(ofDomain(b.name)) - Number(ofDomain(a.name)));
    for (const e of names) await look(rjoin(home, "domains", e.name, "public_html"), ofDomain(e.name) ? 70 : names.length === 1 ? 45 : 25);
  }
  for (const [name] of dirs) {
    if (!DOMAIN_LIKE.test(name)) continue;
    const inside = await look(rjoin(home, name), ofDomain(name) ? 65 : 12);
    for (const [web] of WEB_NAMES) if (ofDomain(name) && inside.some((e) => isDir(e) && e.name === web)) await look(rjoin(home, name, web), 70);
  }
  // Many FTP accounts open right inside the web folder.
  if (top.some((e) => e.type === "file" && INDEX.test(e.name))) {
    seen.set(home, { folder: { path: home, entries: top.length, index: true, confirmed: false }, score: seen.size ? 35 : 50, list: top });
  }
  if (!seen.size) {
    for (const e of await t.list("/var/www").catch(() => [] as RemoteEntry[])) {
      if (!isDir(e)) continue;
      const inside = await look(rjoin("/var/www", e.name), ofDomain(e.name) ? 60 : e.name === "html" ? 30 : 10);
      for (const web of ["public_html", "html", "public", "htdocs"]) if (e.name !== web && inside.some((x) => isDir(x) && x.name === web)) await look(rjoin("/var/www", e.name, web), ofDomain(e.name) ? 65 : 12);
    }
  }

  const ranked = [...seen.values()].sort((a, b) => b.score - a.score || a.folder.path.length - b.folder.path.length);
  if (domain && url && ranked.length) {
    note(`checking which folder ${domain} is served from`);
    const base = (/^https?:\/\//i.test(url) ? url : `https://${url}`).replace(/\/+$/, "");
    for (const c of ranked.slice(0, 6)) {
      if (await servesFrom(base, c.list)) {
        c.folder.confirmed = true;
        c.score += 1000;
        break;
      }
    }
    ranked.sort((a, b) => b.score - a.score);
  }
  return { home, folders: ranked.map((r) => r.folder).slice(0, 12) };
}

/** Fetch a few of the folder's plain files from the public address: same names and same sizes means this is the folder. */
async function servesFrom(base: string, list: RemoteEntry[]): Promise<boolean> {
  const rank = (n: string) => (/\.(css|js|svg|png|jpe?g|webp|gif|ico)$/i.test(n) ? 0 : /\.(txt|xml|json)$/i.test(n) ? 1 : /^index\.html?$/i.test(n) ? 2 : 9);
  const files = list.filter((e) => e.type === "file" && e.size > 0 && e.size < 1024 * 1024 && rank(e.name) < 9).sort((a, b) => rank(a.name) - rank(b.name) || a.size - b.size);
  for (const f of files.slice(0, 3)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_WAIT_MS);
    try {
      const res = await fetch(`${base}/${encodeURIComponent(f.name)}`, { signal: ctrl.signal, headers: { "cache-control": "no-cache" } });
      if (res.ok && (await res.arrayBuffer()).byteLength === f.size) return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}
