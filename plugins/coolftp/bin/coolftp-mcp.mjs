#!/usr/bin/env node
// Starts the coolFTP MCP server for the plugin. The plugin ships its own copy of the coolftp CLI
// (server/coolftp.js, one file with no dependencies), so a plugin update brings server changes
// with it and nothing else needs installing. COOLFTP_BIN points at another coolftp instead; a
// copy missing from the plugin falls back to a coolftp on PATH, then to npx. stdio is passed
// straight through.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const plugin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundled = path.join(plugin, "server", "coolftp.js");

// Lets the server say when a newer plugin is out. Only its own copy updates with the plugin.
function pluginVersion() {
  try {
    return JSON.parse(readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

const win = process.platform === "win32";

function onPath(name) {
  const exts = win ? [".cmd", ".exe", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

const installed = process.env.COOLFTP_BIN || (existsSync(bundled) ? bundled : onPath("coolftp"));
const script = installed && /\.[cm]?js$/i.test(installed);
const [cmd, args] = script
  ? [process.execPath, [installed, "mcp"]]
  : installed
    ? [installed, ["mcp"]]
    : ["npx", ["-y", "coolftp@latest", "mcp"]];

// Windows runs .cmd shims (npx, a global coolftp) only through the shell. The arguments are fixed,
// and a path with spaces is quoted for cmd.exe.
const shell = win && !script;
const child = spawn(shell && /\s/.test(cmd) ? `"${cmd}"` : cmd, args, {
  stdio: "inherit",
  shell,
  env: { ...process.env, npm_config_update_notifier: "false", ...(installed === bundled ? { COOLFTP_PLUGIN_VERSION: pluginVersion() ?? "" } : {}) },
});

child.on("error", (err) => {
  process.stderr.write(`coolFTP: could not start the MCP server (${err.message}). Install Node 18+ and run: npm i -g coolftp\n`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
