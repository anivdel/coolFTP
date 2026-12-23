import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import { gitIgnored } from "./git.js";
import { formatBytes, writeJson, readJson, toPosix } from "./paths.js";
import { cleanRemotePath, findProjectFile, resolveProject } from "./project.js";
import type { DiffPlan, ManifestFile, PlanWarning, ProjectConfig, ResolvedProject } from "./types.js";

const MB = 1024 * 1024;
/** Files git was told to leave out, adding up to this much, are almost always local renders or exports. */
export const UNEXPECTED_BYTES = 10 * MB;
export const LARGE_FILE_BYTES = 25 * MB;
export const LARGE_TOTAL_BYTES = 100 * MB;

/** Names that do not belong on a public web server: whoever guesses the address can download them. */
const PRIVATE: RegExp[] = [
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|p12|pfx|ppk|kdbx|jks|keystore)$/i,
  /(^|\/)(\.?env|[^/]+\.env)(\.(local|dev|development|prod|production|staging|test|txt|bak|old))?$/i,
  /\.(sql|sqlite3?|dump)(\.(gz|zip|bz2|xz|zst))?$/i,
  /\.(php|html?|js|ts|json|ini|conf|config|ya?ml|py|rb|aspx?)\.(bak|old|orig|save|swp)$/i,
  /(^|\/)[^/]+\.(php|ini|conf)~$/i,
  /(^|\/)(credentials|secrets?|service[-_]account)[^/]*\.(json|ya?ml|txt|ini|toml)$/i,
  /(^|\/)\.(htpasswd|npmrc|netrc|pypirc|git-credentials|my\.cnf|pgpass)$/i,
  /(^|\/)\.(aws|ssh|gnupg|docker)\//i,
  /(^|\/)(\.vscode\/sftp|sftp-config|\.ftpconfig|\.mcp)(\.json)?$/i,
  /(^|\/)\.claude\/settings\.local\.json$/i,
  /(^|\/)backups?\/.+\.(zip|tar|tgz|gz|7z|rar)$/i,
];

/** ".key" is a private key or a Keynote file; a key is tiny. */
const isPrivateName = (rel: string, size: number) => PRIVATE.some((r) => r.test(rel)) || (/\.key$/i.test(rel) && size < 64 * 1024);

/** Patterns that cover these files and nothing else that is deployed: "*.mp4" when every .mp4 is among them. */
export function suggestPatterns(files: string[], all: string[]): string[] {
  const hit = new Set(files);
  const out: string[] = [];
  const rest: string[] = [];
  const byExt = new Map<string, string[]>();
  for (const f of files) {
    const ext = path.posix.extname(f).toLowerCase();
    if (!ext) rest.push(f);
    else byExt.set(ext, [...(byExt.get(ext) ?? []), f]);
  }
  for (const [ext, list] of byExt) {
    if (list.length >= 3 && all.every((f) => path.posix.extname(f).toLowerCase() !== ext || hit.has(f))) out.push(`*${ext}`);
    else rest.push(...list);
  }
  return [...out, ...rest.map((f) => "/" + f.replace(/([*?[\]\\])/g, "\\$1"))].slice(0, 20);
}

/**
 * What a person would want to hear before these files go up. Only files new to the server count:
 * something already live was let through once. Entries with `stop` hold a deploy until confirmed.
 */
export function reviewPlan(plan: DiffPlan, local: Record<string, ManifestFile>, project: ResolvedProject): PlanWarning[] {
  const allow = project.config.allow?.length ? ignore().add(project.config.allow) : undefined;
  const fresh = plan.add.filter((f) => !allow?.ignores(f));
  const all = Object.keys(local);
  const size = (list: string[]) => list.reduce((n, f) => n + local[f].size, 0);
  const plural = (n: number) => `${n} new file${n === 1 ? "" : "s"}`;
  const out: PlanWarning[] = [];

  const secret = fresh.filter((f) => isPrivateName(f, local[f].size));
  if (secret.length) {
    out.push({
      kind: "private",
      stop: true,
      files: secret,
      bytes: size(secret),
      suggest: suggestPatterns(secret, all),
      message: `${plural(secret.length)} look${secret.length === 1 ? "s" : ""} private (keys, passwords, databases or backup copies). On a web server anyone who guesses the address could download ${secret.length === 1 ? "it" : "them"}.`,
    });
  }

  const others = fresh.filter((f) => !secret.includes(f));
  const unversioned = others.length ? gitIgnored(project.root, project.localDir, others) : [];
  if (unversioned.length) {
    const bytes = size(unversioned);
    out.push({
      kind: "gitignored",
      stop: bytes >= UNEXPECTED_BYTES,
      files: unversioned,
      bytes,
      suggest: suggestPatterns(unversioned, all),
      message: `${plural(unversioned.length)} (${formatBytes(bytes)}) ${unversioned.length === 1 ? "is" : "are"} ignored by this project's git, so ${unversioned.length === 1 ? "it" : "they"} may not be meant for the site.`,
    });
  }

  const rest = [...others.filter((f) => !unversioned.includes(f)), ...plan.change];
  const big = rest.filter((f) => local[f].size >= LARGE_FILE_BYTES);
  if (big.length || (plan.bytes >= LARGE_TOTAL_BYTES && !out.some((w) => w.stop))) {
    const top = (big.length ? big : rest).sort((a, b) => local[b].size - local[a].size).slice(0, 10);
    out.push({
      kind: "large",
      stop: false,
      files: top,
      bytes: plan.bytes,
      suggest: [],
      message: `This is a large upload: ${formatBytes(plan.bytes)}${top[0] ? `, the biggest file is ${top[0]} (${formatBytes(local[top[0]].size)})` : ""}.`,
    });
  }
  return out;
}

/** The refusal a deploy gives when something in the plan needs a yes first. */
export function stopMessage(warnings: PlanWarning[]): string | undefined {
  const stops = warnings.filter((w) => w.stop);
  if (!stops.length) return undefined;
  const lines = stops.map((w) => `${w.message}\n  ${w.files.slice(0, 8).join("\n  ")}${w.files.length > 8 ? `\n  … and ${w.files.length - 8} more` : ""}`);
  const suggest = [...new Set(stops.flatMap((w) => w.suggest))];
  return (
    `Nothing was uploaded, because this deploy needs a yes first.\n${lines.join("\n")}\n` +
    `To keep them off the server for good, ignore them (coolftp_ignore, or: coolftp ignore ${suggest.slice(0, 5).map((s) => `"${s}"`).join(" ")}${suggest.length > 5 ? " …" : ""}), then deploy again. ` +
    `To deploy other files only, name them (only, or: coolftp deploy <paths>). To send these too, confirm (confirm: true, or --yes).`
  );
}

/** A full path becomes the pattern for that file; a "/pattern" that Git Bash turned into a Windows path is put back. */
function asPattern(p: string, localDir: string): string {
  if (!path.isAbsolute(p) || (p.startsWith("/") && !fs.existsSync(p))) return p;
  const rel = toPosix(path.relative(localDir, p));
  if (rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel)) return "/" + rel;
  const git = /^[a-z]:[\\/](?:Program Files(?: \(x86\))?[\\/])?Git[\\/](.+)$/i.exec(p);
  return git ? "/" + toPosix(git[1]) : cleanRemotePath(p);
}

/**
 * Add patterns to what a project never deploys. They go into .coolftpignore, or into .coolftp.json
 * when the deployed folder is a build output that the next build would wipe.
 */
export function addIgnore(cwd: string, patterns: string[]): { file: string; added: string[]; already: string[] } {
  const configPath = findProjectFile(cwd);
  if (!configPath) throw new Error(`No .coolftp.json in ${cwd} or above it. Link the project first (coolftp_init, or: coolftp init <site>).`);
  const project = resolveProject(cwd);
  const wanted = [...new Set(patterns.map((p) => asPattern(p.trim(), project.localDir).replace(/\\(?![*?[\]\\!#])/g, "/")).filter(Boolean))];
  if (!wanted.length) throw new Error("Name at least one file or pattern to ignore.");
  if (path.resolve(project.localDir) !== path.resolve(project.root)) {
    const config = readJson<ProjectConfig>(configPath, { site: "" });
    const have = new Set(config.ignore ?? []);
    const added = wanted.filter((p) => !have.has(p));
    if (added.length) writeJson(configPath, { ...config, ignore: [...(config.ignore ?? []), ...added] });
    return { file: configPath, added, already: wanted.filter((p) => have.has(p)) };
  }
  const file = path.join(project.root, ".coolftpignore");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const added = wanted.filter((p) => !have.has(p));
  if (added.length) fs.writeFileSync(file, text + (text && !text.endsWith("\n") ? "\n" : "") + added.join("\n") + "\n");
  return { file, added, already: wanted.filter((p) => have.has(p)) };
}
