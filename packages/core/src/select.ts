import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import { toPosix } from "./paths.js";

/**
 * Which files of a project a partial deploy covers. Each entry of `only` is a file, a folder or a
 * gitignore-style pattern ("*.css"). Paths may be given from the deployed folder, from the folder
 * the command runs in, or absolute. An entry that covers nothing is an error, never a silent no-op:
 * "deployed" must not mean "the path had a typo".
 */
export function selectFiles(only: string[], where: { cwd: string; root: string; localDir: string }, known: string[]): (rel: string) => boolean {
  const fold = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const names = known.map(fold);
  const matchers: Array<(rel: string) => boolean> = [];

  for (const raw of only) {
    const entry = raw.trim();
    if (!entry) continue;
    const covers = (rel: string) => {
      const r = fold(rel);
      return r === "" ? () => true : (f: string) => fold(f) === r || fold(f).startsWith(r + "/");
    };
    let outside: string | undefined;
    let excluded: string | undefined;
    let found: ((rel: string) => boolean) | undefined;
    for (const base of [where.localDir, where.cwd, where.root]) {
      const abs = path.resolve(base, entry);
      const rel = toPosix(path.relative(where.localDir, abs));
      const exists = fs.existsSync(abs);
      if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
        if (exists) outside = abs;
        continue;
      }
      const match = covers(rel);
      if (names.some(match)) {
        found = match;
        break;
      }
      if (exists) excluded = rel;
    }
    if (!found && /[*?[]/.test(entry)) {
      const ig = ignore().add(toPosix(entry).replace(/^\.\//, "").replace(/^([!#])/, "\\$1"));
      const match = (rel: string) => ig.ignores(rel);
      if (known.some(match)) found = match;
    }
    if (!found) {
      if (excluded) throw new Error(`"${entry}" is never deployed: coolFTP's ignore rules (.coolftpignore, "ignore" in .coolftp.json, or a built-in rule) exclude it, or the folder is empty. Nothing was uploaded.`);
      if (outside) throw new Error(`"${entry}" is outside the folder this project deploys (${where.localDir}). Nothing was uploaded.`);
      throw new Error(`Nothing matches "${entry}" in ${where.localDir}. Nothing was uploaded.`);
    }
    matchers.push(found);
  }
  if (!matchers.length) return () => true;
  return (rel) => matchers.some((m) => m(rel));
}
