import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { ConnectError, FREE_SITE_LIMIT, HOST_PRESETS, findProjectFile, hostPreset, loadSites, probeServer, type PublicSite, type ServerDetails, type Site } from "@coolftp/core";
import { siteFrom, siteNameFrom, withSavedSecrets, type SaveSite } from "./setup.js";

/** Questions on a terminal. Hidden answers are not echoed and never reach the shell's history. */
export class Asker {
  private muted = false;
  private rl: readline.Interface;
  private lines: string[] = [];
  private waiting?: (line: string | null) => void;
  private ended = false;

  constructor() {
    const out = new Writable({
      write: (chunk, _enc, cb) => {
        if (!this.muted) process.stderr.write(chunk);
        cb();
      },
    });
    this.rl = readline.createInterface({ input: process.stdin, output: out, terminal: Boolean(process.stdin.isTTY) || process.env.COOLFTP_ASK === "tty" });
    this.rl.on("line", (line) => {
      if (this.waiting) this.waiting(line);
      else this.lines.push(line);
    });
    this.rl.on("close", () => {
      this.ended = true;
      this.waiting?.(null);
    });
    this.rl.on("SIGINT", () => this.rl.close());
  }

  private next(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.ended) return Promise.reject(new Error("Cancelled. Nothing was saved."));
    return new Promise((resolve, reject) => {
      this.waiting = (line) => {
        this.waiting = undefined;
        if (line === null) reject(new Error("Cancelled. Nothing was saved."));
        else resolve(line);
      };
    });
  }

  async ask(question: string, fallback = ""): Promise<string> {
    const prompt = `${question}${fallback ? ` [${fallback}]` : ""}: `;
    if (this.ended) process.stderr.write(prompt);
    else {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    }
    return (await this.next()).trim() || fallback;
  }

  async hidden(question: string): Promise<string> {
    process.stderr.write(`${question}: `);
    this.muted = true;
    try {
      return await this.next();
    } finally {
      this.muted = false;
      process.stderr.write("\n");
    }
  }

  async yes(question: string, fallback: boolean): Promise<boolean> {
    const a = (await this.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"}`)).toLowerCase();
    return a ? a.startsWith("y") : fallback;
  }

  async pick(question: string, options: string[], fallback = 1): Promise<number> {
    options.forEach((o, i) => process.stderr.write(`  ${String(i + 1).padStart(2)}. ${o}\n`));
    for (;;) {
      const n = Number(await this.ask(question, String(fallback)));
      if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
      process.stderr.write(`  Type a number from 1 to ${options.length}.\n`);
    }
  }

  close(): void {
    this.rl.close();
  }
}

const say = (s = "") => process.stderr.write(s + "\n");

/** The whole of "add a server" as questions, one at a time. Nothing is saved until the login worked. */
export async function guidedAdd(name: string | undefined, given: Partial<ServerDetails>, deps: { save: SaveSite; link: (site: string) => Promise<string>; pro: () => Promise<boolean> }): Promise<{ site: PublicSite; linked?: string }> {
  const existing = name ? loadSites().find((s) => s.name.toLowerCase() === name.toLowerCase()) : undefined;
  if (!existing && loadSites().length >= FREE_SITE_LIMIT && !(await deps.pro())) {
    throw new Error(`coolFTP Free covers ${FREE_SITE_LIMIT} site and you already have ${loadSites().length}. Pro is unlimited: https://coolftp.com/#pro`);
  }
  const q = new Asker();
  try {
    say(existing ? `Updating ${existing.name}. Press Enter to keep what is in [brackets].` : "Add your server. Have your web host's FTP or SSH login at hand.");
    say();
    let preset = given.preset;
    if (!preset && !existing) {
      preset = HOST_PRESETS[await q.pick("Who hosts your site?", HOST_PRESETS.map((h) => h.name), HOST_PRESETS.length)].id;
    }
    const hosting = hostPreset(preset);
    if (hosting) say(`\n${hosting.where}\n`);
    const url = await q.ask("Website address, for example https://example.com (optional)", given.url ?? existing?.url);
    let details: ServerDetails = { host: given.host ?? existing?.host ?? "", username: given.username ?? existing?.username ?? "", url: url || undefined, preset, protocol: given.protocol ?? existing?.protocol, port: given.port ?? existing?.port, privateKeyPath: given.privateKeyPath ?? existing?.privateKeyPath, passphrase: given.passphrase, password: given.password };
    let askPassword = !details.password;

    for (let attempt = 1; ; attempt++) {
      if (attempt > 1 || !given.host) details.host = await q.ask("Server name", details.host || undefined);
      if (attempt > 1 || !given.username) details.username = await q.ask("Username", details.username || undefined);
      if (askPassword) {
        const keep = withSavedSecrets({ ...details, password: undefined }, existing?.name).reused;
        const typed = await q.hidden(keep ? "Password (hidden, Enter keeps the saved one)" : "Password (hidden, Enter to use an SSH key)");
        details.password = typed || undefined;
      }
      askPassword = true;
      const ready = withSavedSecrets(details, existing?.name);
      try {
        const probe = await probeServer(ready.details, (m) => say(`  ${m}`));
        say(`\nLogged in to ${probe.host} over ${probe.protocol.toUpperCase()}.\n`);
        const options = probe.folders.map((f) => `${f.path}  ${f.confirmed ? "(your website is served from here)" : f.entries ? `(${f.index ? "has a home page, " : ""}${f.entries} items)` : "(empty)"}`);
        const at = probe.folders.findIndex((f) => f.path === existing?.remoteRoot);
        const n = options.length ? await q.pick("Which folder is your website in?", [...options, "another folder"], (at < 0 ? 0 : at) + 1) : 0;
        let folder = probe.folders[n]?.path;
        while (!folder) {
          const typed = await q.ask("Folder on the server", existing?.remoteRoot ?? probe.home);
          if (/^[/~]/.test(typed)) folder = typed;
          else say("  It has to start with /, for example /public_html.");
        }
        let siteName = existing?.name ?? name ?? "";
        while (!siteName) {
          const typed = await q.ask("Name for this site", siteNameFrom(details.url, probe.host));
          if (loadSites().some((s) => s.name.toLowerCase() === typed.toLowerCase())) say(`  You already have a site called ${typed}.`);
          else siteName = typed;
        }
        const site = await deps.save(siteFrom(siteName, folder, details, probe, ready.reused));
        say(`\n✔ ${site.name} is saved. Files go to ${site.remoteRoot}.`);
        const here = process.cwd();
        let linked: string | undefined;
        if (!findProjectFile(here) && path.resolve(here) !== path.resolve(process.env.USERPROFILE || process.env.HOME || "")) {
          if (await q.yes(`Deploy this folder (${here}) to it from now on?`, false)) linked = await deps.link(site.name);
        }
        say(linked ? "\nNext: coolftp diff shows what would go up, coolftp deploy sends it." : `\nNext: in your project folder run  coolftp init "${site.name}"  and then  coolftp deploy`);
        return { site, linked };
      } catch (err) {
        if (!(err instanceof ConnectError)) throw err;
        say(`\n✖ ${err.message}\n`);
        if (err.problem === "hostkey") throw err;
        if (err.problem === "plain-only" && (await q.yes("Connect without encryption anyway?", false))) {
          details = { ...details, allowPlainFtp: true };
          askPassword = false;
          given = { ...given, host: details.host, username: details.username };
          attempt = 0;
          continue;
        }
        if (attempt >= 5) throw new Error("Could not connect. Nothing was saved.");
      }
    }
  } finally {
    q.close();
  }
}

/** The password from a pipe or a file, for scripts: `coolftp site add ... --password-stdin < file`. */
export async function readStdinSecret(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c as Buffer));
  const secret = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (!secret) throw new Error("--password-stdin was given but nothing arrived on standard input.");
  return secret;
}
