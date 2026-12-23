import { execFileSync, spawnSync } from "node:child_process";
import type { GitInfo } from "./types.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Returns git info for a directory, or undefined when it is not inside a repo. */
export function gitInfo(cwd: string): GitInfo | undefined {
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const subject = git(cwd, ["log", "-1", "--format=%s"]);
    const dirty = git(cwd, ["status", "--porcelain"]).length > 0;
    return { commit, short: commit.slice(0, 7), branch, subject, dirty };
  } catch {
    return undefined;
  }
}

/** Resolve a ref (branch, tag, short hash) to a full commit hash, or undefined. */
export function gitRevParse(cwd: string, ref: string): string | undefined {
  try {
    return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    return undefined;
  }
}

/**
 * Of these files (relative to dir), the ones git is told to ignore and does not track. Empty when
 * dir is outside a repo, or is ignored as a whole: a build folder is ignored and still the site.
 */
export function gitIgnored(root: string, dir: string, files: string[]): string[] {
  const run = (cwd: string, args: string[], input?: string) => {
    const r = spawnSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    return { code: r.status, out: r.stdout ?? "" };
  };
  try {
    if (dir !== root && run(root, ["check-ignore", "-q", dir]).code === 0) return [];
    const r = run(dir, ["check-ignore", "--stdin", "-z"], files.join("\0") + "\0");
    if (r.code !== 0) return [];
    const hit = new Set(r.out.split("\0").filter(Boolean));
    return files.filter((f) => hit.has(f));
  } catch {
    return [];
  }
}

/** Check out a commit into a separate directory without touching the working tree. */
export function gitWorktreeAdd(cwd: string, dir: string, commit: string): void {
  git(cwd, ["worktree", "add", "--detach", dir, commit]);
}

export function gitWorktreeRemove(cwd: string, dir: string): void {
  try {
    git(cwd, ["worktree", "remove", "--force", dir]);
  } catch {
    /* best effort; git worktree prune cleans up later */
  }
}

/** Stage everything and commit. Returns the new commit hash, or undefined when nothing to commit. */
export function gitCommitAll(cwd: string, message: string): string | undefined {
  try {
    git(cwd, ["add", "-A"]);
    if (git(cwd, ["status", "--porcelain"]).length === 0) return undefined;
    git(cwd, ["commit", "-m", message]);
    return git(cwd, ["rev-parse", "HEAD"]);
  } catch (e) {
    throw new Error(`git commit failed: ${(e as Error).message}`);
  }
}
