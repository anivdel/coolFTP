/*
 * Tests for the parts that keep a deploy from surprising anyone: partial deploys, the review of
 * private or unexpected files, edits made on the server, guided setup (page and terminal), the
 * update notice, and an older desktop app in the middle. Local servers and temp folders only.
 *   npm run build && npm run test:features
 */
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const http = require("node:http");
const { execFileSync, spawn } = require("node:child_process");
const { FtpSrv } = require("ftp-srv");
const { startSftpServer } = require("../lib/sftp-server.cjs");

const REPO = path.resolve(__dirname, "..", "..");
const CLI = path.join(REPO, "packages", "cli", "dist", "coolftp.js");
const only = process.argv[2];
let failures = 0;

const noop = () => undefined;
const log = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, child: () => log };
const made = [];
const tmpDir = (name) => {
  made.push(fs.mkdtempSync(path.join(os.tmpdir(), `coolftp-feat-${name}-`)));
  return made[made.length - 1];
};
const put = (dir, files) => {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
};
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@coolftp.local", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

let pasv = 50400;
async function ftpServer(root, { tls, user = "demo", password = "secret" } = {}) {
  const port = await freePort();
  const from = (pasv += 60);
  const srv = new FtpSrv({ url: `ftp://127.0.0.1:${port}`, pasv_url: "127.0.0.1", pasv_min: from, pasv_max: from + 50, anonymous: false, log, ...(tls ? { tls } : {}) });
  srv.on("login", (l, resolve, reject) => (l.username === user && l.password === password ? resolve({ root }) : reject(new Error("bad credentials"))));
  await srv.listen();
  return { port, close: () => srv.close() };
}

function webServer(root) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = decodeURIComponent(req.url.split("?")[0]);
      fs.readFile(path.join(root, p.endsWith("/") ? p + "index.html" : p), (err, data) => {
        res.writeHead(err ? 404 : 200);
        res.end(err ? "not here" : data);
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

/** Run the built CLI. `input` is what gets typed. */
function run(home, cwd, args, { env = {}, input, direct = true } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...(direct ? ["--direct"] : []), ...args], {
      cwd,
      env: { ...process.env, COOLFTP_HOME: home, COOLFTP_AGENT: "test", COOLFTP_NO_UPDATE_CHECK: "1", COOLFTP_NO_BROWSER: "1", NO_COLOR: "1", ...env },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    if (input !== undefined) child.stdin.end(input);
    child.on("close", (code) => {
      let json;
      try {
        json = JSON.parse(stdout);
      } catch {
        /* not a --json call */
      }
      resolve({ code, stdout, stderr, all: stdout + stderr, json });
    });
  });
}

/** Answer a prompt at a time, as a person at a terminal would: the next line is typed when the question is on screen. */
function answer(home, cwd, args, answers) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "--direct", ...args], { cwd, env: { ...process.env, COOLFTP_HOME: home, COOLFTP_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COOLFTP_ASK: "tty" }, stdio: ["pipe", "pipe", "pipe"] });
    const left = [...answers];
    let all = "";
    let from = 0;
    child.stdout.on("data", (d) => (all += d));
    child.stderr.on("data", (d) => {
      all += d;
      // eslint-disable-next-line no-control-regex
      const fresh = all.slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      if (left.length && /: $/.test(fresh)) {
        from = all.length;
        const next = left.shift();
        setTimeout(() => child.stdin.write(next + "\r"), 30);
      }
    });
    const timer = setTimeout(() => child.kill(), 40_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, all, left })));
  });
}

/** An MCP client over stdio, just enough to call tools. */
function mcp(home, cwd, env = {}) {
  const child = spawn(process.execPath, [CLI, "--direct", "mcp"], { cwd, env: { ...process.env, COOLFTP_HOME: home, COOLFTP_NO_UPDATE_CHECK: "1", COOLFTP_NO_BROWSER: "1", COOLFTP_FORM_WAIT_MS: "300", ...env }, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let buf = "";
  let id = 0;
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m);
    }
  });
  const send = (method, params, note) => {
    const msg = { jsonrpc: "2.0", method, params, ...(note ? {} : { id: ++id }) };
    child.stdin.write(JSON.stringify(msg) + "\n");
    return note ? undefined : new Promise((r) => waiting.set(msg.id, r));
  };
  return {
    child,
    start: async () => {
      await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      send("notifications/initialized", {}, true);
    },
    tools: async () => (await send("tools/list", {})).result.tools,
    call: async (name, args = {}) => {
      const r = (await send("tools/call", { name, arguments: args })).result;
      const text = r.content[0].text;
      let json;
      try {
        json = JSON.parse(text.slice(text.indexOf("{")));
      } catch {
        /* an error or plain text */
      }
      return { text, json, isError: Boolean(r.isError) };
    },
  };
}

const suites = {
  "deploy only chosen files": async (check) => {
    const tmp = tmpDir("only");
    const server = path.join(tmp, "server");
    const web = path.join(server, "public_html");
    const P = path.join(tmp, "site");
    const home = path.join(tmp, "home");
    // The host already has an older copy of the site that coolFTP knows nothing about.
    put(web, { "index.html": "server's own old page", "css/style.css": "old css", "same.txt": "same" });
    put(P, { "index.html": "<h1>v1</h1>", "css/style.css": "body{color:blue}", "css/extra.css": "a{}", "js/app.js": "1", "same.txt": "same" });
    const ftp = await ftpServer(server);
    const cf = (...a) => run(home, P, ["--json", ...a]);
    const read = (f) => (fs.existsSync(path.join(web, f)) ? fs.readFileSync(path.join(web, f), "utf8") : null);
    const manifest = () => JSON.parse(read(".coolftp/manifest.json"));
    await cf("site", "add", "demo", "--host", "127.0.0.1", "--port", String(ftp.port), "--user", "demo", "--password", "secret", "--protocol", "ftp", "--root", "/public_html");
    await cf("init", "demo");

    const typo = await cf("deploy", "css/nope.css");
    check("a path that matches nothing is an error and sends nothing", typo.code === 1 && /Nothing matches "css\/nope\.css"/.test(typo.json.error) && !fs.existsSync(path.join(web, ".coolftp")), typo.all);
    const outside = await cf("deploy", "../server");
    check("a path outside the project is refused", outside.code === 1 && /outside the folder/.test(outside.json.error), outside.all);

    const first = await cf("deploy", "css");
    check("only the chosen folder goes up", first.code === 0 && read("css/style.css") === "body{color:blue}" && read("css/extra.css") === "a{}" && read("index.html") === "server's own old page" && read("js/app.js") === null, first.all);
    check("the result says what was left alone", first.json?.plan.others?.add === 1 && first.json.plan.others.change === 1, JSON.stringify(first.json?.plan));
    const after = await cf("diff");
    check("the rest is still waiting afterwards", after.json?.plan.add.join() === "js/app.js" && after.json.plan.change.join() === "index.html", JSON.stringify(after.json?.plan));
    check("a file the server already had is not sent again", !after.json?.plan.add.includes("same.txt") && !after.json?.plan.change.includes("same.txt"));

    const full = await cf("deploy");
    check("the page the server had is kept for undo", full.code === 0 && "index.html" in (full.json.record.backup?.changed ?? {}), JSON.stringify(full.json?.record?.backup));

    put(P, { "index.html": "<h1>version 2</h1>", "css/style.css": "body{color:navy}" });
    const one = await cf("deploy", "index.html");
    check("one file is deployed", one.code === 0 && one.json.record.changed === 1 && one.json.record.added === 0 && read("index.html").includes("version 2") && read("css/style.css") === "body{color:blue}", one.all);
    check("the other changed file is not recorded as deployed", (await cf("diff")).json.plan.change.join() === "css/style.css");
    const undo = await cf("undo");
    check("undo puts back only that file", undo.code === 0 && read("index.html") === "<h1>v1</h1>" && read("css/style.css") === "body{color:blue}", undo.all);

    const sub = await run(home, path.join(P, "css"), ["--json", "deploy", "style.css"]);
    check("paths work from a subfolder", sub.code === 0 && read("css/style.css") === "body{color:navy}" && read("index.html") === "<h1>v1</h1>", sub.all);
    put(P, { "css/style.css": "body{color:teal}", "css/extra.css": "a{b:c}" });
    const glob = await cf("deploy", "*.css");
    check("patterns work", glob.code === 0 && glob.json.record.changed === 2, glob.all);

    fs.rmSync(path.join(P, "css/extra.css"));
    fs.rmSync(path.join(P, "js/app.js"));
    const del = await cf("deploy", "css", "--delete");
    check("--delete stays inside the chosen folder", del.code === 0 && read("css/extra.css") === null && read("js/app.js") === "1" && "js/app.js" in manifest().files, del.all);
    const none = await cf("deploy", "css");
    check("nothing to do is not an error", none.code === 0 && none.json.record.changed === 0, none.all);
    await ftp.close();
  },

  "private and unexpected files": async (check) => {
    const tmp = tmpDir("review");
    const server = path.join(tmp, "server");
    const web = path.join(server, "public_html");
    const P = path.join(tmp, "site");
    const home = path.join(tmp, "home");
    fs.mkdirSync(web, { recursive: true });
    put(P, { ".gitignore": "*.mp4\nlocal.txt\n", "index.html": "<h1>hi</h1>", "backup.sql": "INSERT INTO users", "keys/server.pem": "KEY", "talk.key": Buffer.alloc(70 * 1024), "clip.mp4": Buffer.alloc(11 * 1024 * 1024), "local.txt": "x" });
    git(P, "init", "-q");
    const ftp = await ftpServer(server);
    const cf = (...a) => run(home, P, ["--json", ...a]);
    await cf("site", "add", "demo", "--host", "127.0.0.1", "--port", String(ftp.port), "--user", "demo", "--password", "secret", "--protocol", "ftp", "--root", "/public_html");
    await cf("init", "demo");

    const diff = await cf("diff");
    const kinds = Object.fromEntries((diff.json?.plan.warnings ?? []).map((w) => [w.kind, w]));
    check("a database dump and a key are called private", kinds.private?.stop === true && kinds.private.files.sort().join() === "backup.sql,keys/server.pem", JSON.stringify(kinds.private));
    check("a large Keynote file is not mistaken for a key", !kinds.private?.files.includes("talk.key"));
    check("files git ignores are pointed out, and held when large", kinds.gitignored?.stop === true && kinds.gitignored.files.includes("clip.mp4") && kinds.gitignored.files.includes("local.txt"), JSON.stringify(kinds.gitignored));

    const held = await cf("deploy");
    check("the deploy is held and nothing is sent", held.code === 1 && /Nothing was uploaded/.test(held.json.error) && /backup\.sql/.test(held.json.error) && fs.readdirSync(web).length === 0, held.all);
    const rest = await cf("deploy", "index.html");
    check("other files can still go up by name", rest.code === 0 && fs.existsSync(path.join(web, "index.html")), rest.all);

    const ig = await cf("ignore", "/backup.sql", "*.mp4", "local.txt", path.join(P, "keys", "server.pem"));
    check("ignore writes the patterns", ig.code === 0 && ig.json.added.length === 4 && fs.readFileSync(path.join(P, ".coolftpignore"), "utf8") === "/backup.sql\n*.mp4\nlocal.txt\n/keys/server.pem\n", ig.all);
    const mangled = await cf("ignore", "C:/Program Files/Git/backup.sql");
    check("a pattern Git Bash rewrote is understood", process.platform !== "win32" || (mangled.json?.already?.[0] === "/backup.sql" && !mangled.json.added.length), mangled.all);
    const ok = await cf("deploy");
    check("then the deploy goes through without them", ok.code === 0 && !fs.existsSync(path.join(web, "backup.sql")) && !fs.existsSync(path.join(web, "clip.mp4")) && fs.existsSync(path.join(web, "talk.key")), ok.all);
    const named = await cf("deploy", "backup.sql");
    check("naming an ignored file does not send it", named.code === 1 && /never deployed/.test(named.json.error) && !fs.existsSync(path.join(web, "backup.sql")), named.all);

    put(P, { "export.sql": "-- wanted" });
    const yes = await cf("deploy", "--yes");
    check("--yes sends a held file", yes.code === 0 && fs.existsSync(path.join(web, "export.sql")), yes.all);
    put(P, { "export.sql": "-- wanted, edited" });
    check("a file that is already live is not held again", (await cf("deploy")).code === 0);
    const cfg = JSON.parse(fs.readFileSync(path.join(P, ".coolftp.json"), "utf8"));
    fs.writeFileSync(path.join(P, ".coolftp.json"), JSON.stringify({ ...cfg, allow: ["data/*.sql"] }));
    put(P, { "data/schema.sql": "create" });
    check('"allow" in .coolftp.json lets chosen files through', (await cf("deploy")).code === 0 && fs.existsSync(path.join(web, "data/schema.sql")));
    await cf("init", "demo");
    check("linking again keeps the allow list", JSON.parse(fs.readFileSync(path.join(P, ".coolftp.json"), "utf8")).allow?.[0] === "data/*.sql");

    // A build folder is ignored by git as a whole and is exactly what should go up.
    const B = path.join(tmp, "built");
    put(B, { ".gitignore": "dist/\n", "dist/app.js": Buffer.alloc(11 * 1024 * 1024, 1), "dist/index.html": "x" });
    git(B, "init", "-q");
    await run(home, B, ["init", "demo", "--local-dir", "dist", "--remote-root", "/public_html/b"]);
    const built = await run(home, B, ["--json", "diff"]);
    check("an ignored build folder raises no warning", built.code === 0 && !built.json.plan.warnings, JSON.stringify(built.json?.plan));
    const inConfig = await run(home, B, ["--json", "ignore", "*.map"]);
    check("ignoring in a build project goes to .coolftp.json, not the build output", inConfig.json?.file.endsWith(".coolftp.json") && JSON.parse(fs.readFileSync(path.join(B, ".coolftp.json"), "utf8")).ignore[0] === "*.map", inConfig.all);
    await ftp.close();
  },

  "edits made on the server": async (check) => {
    const tmp = tmpDir("server");
    const server = path.join(tmp, "server");
    const web = path.join(server, "public_html");
    const P = path.join(tmp, "site");
    const home = path.join(tmp, "home");
    fs.mkdirSync(web, { recursive: true });
    put(P, { "index.html": "one", "about.html": "about", "gone.html": "gone" });
    const sftp = await startSftpServer({ port: await freePort(), root: server });
    const port = sftp.address?.().port ?? sftp.port;
    const cf = (...a) => run(home, P, ["--json", ...a]);
    const read = (f) => (fs.existsSync(path.join(web, f)) ? fs.readFileSync(path.join(web, f), "utf8") : null);
    await cf("site", "add", "demo", "--host", "127.0.0.1", "--port", String(port), "--user", "demo", "--password", "secret", "--root", "/public_html");
    await cf("init", "demo");
    const first = await cf("deploy");
    check("first deploy", first.code === 0 && read("index.html") === "one", first.all);

    put(web, { "index.html": "edited in the hosting panel", "new.html": "made on the server" });
    fs.rmSync(path.join(web, "gone.html"));
    put(P, { "index.html": "two", "new.html": "made here", "gone.html": "gone, changed" });
    const diff = await cf("diff");
    const w = diff.json?.plan.warnings?.find((x) => x.kind === "server");
    check("the plan says which files changed there", w && w.files.sort().join() === "index.html,new.html" && w.stop === false, JSON.stringify(diff.json?.plan));
    check("a file already there counts as a change, a missing one as new", diff.json?.plan.change.join() === "index.html,new.html" && diff.json.plan.add.join() === "gone.html", JSON.stringify(diff.json?.plan));
    const dep = await cf("deploy");
    check("deploy replaces them", dep.code === 0 && read("index.html") === "two" && read("new.html") === "made here" && read("gone.html") === "gone, changed", dep.all);
    const undo = await cf("undo");
    check("undo brings back the server's versions", undo.code === 0 && read("index.html") === "edited in the hosting panel" && read("new.html") === "made on the server", undo.all);
    put(P, { "about.html": "about 2" });
    const quiet = await cf("diff", "about.html");
    check("no warning when nobody touched the server", !quiet.json?.plan.warnings, JSON.stringify(quiet.json?.plan));
    await sftp.close();
  },

  "finding the way in and the web folder": async (check) => {
    const tmp = tmpDir("probe");
    const coreFile = path.join(tmp, "core.cjs");
    require("esbuild").buildSync({ entryPoints: [path.join(REPO, "packages/core/src/index.ts")], outfile: coreFile, bundle: true, platform: "node", format: "cjs", target: "node18", external: ["electron", "cpu-features", "*.node"], logLevel: "silent" });
    process.env.COOLFTP_HOME = path.join(tmp, "home");
    const core = require(coreFile);
    const tryIt = async (d) => {
      try {
        return { ok: await core.probeServer(d) };
      } catch (e) {
        return { problem: e.problem, message: e.message };
      }
    };
    check("a pasted address is cleaned up", JSON.stringify(core.parseHost(" ftps://me@FTP.Example.com:2121/public_html ")) === JSON.stringify({ host: "ftp.example.com", port: 2121, protocol: "ftps" }) && core.parseHost("https://example.com/x").host === "example.com");

    const hostinger = path.join(tmp, "hostinger");
    put(hostinger, { "domains/one.test/public_html/index.php": "1", "domains/two.test/public_html/index.html": "two", "domains/two.test/public_html/look.css": "css two", "logs/x": "" });
    const web = await webServer(path.join(hostinger, "domains/two.test/public_html"));
    const plain = await ftpServer(hostinger);
    const base = { host: "127.0.0.1", port: plain.port, username: "demo", password: "secret", protocol: "ftps" };
    const no = await tryIt(base);
    check("plain FTP is never used without a yes", no.problem === "plain-only" && /unencrypted/.test(no.message), JSON.stringify(no));
    const yes = await tryIt({ ...base, allowPlainFtp: true, url: `http://127.0.0.1:${web.port}` });
    check("with a yes it connects", yes.ok?.protocol === "ftp", JSON.stringify(yes));
    check("the folder the site is served from is confirmed", yes.ok?.folders[0].path === "/domains/two.test/public_html" && yes.ok.folders[0].confirmed && !yes.ok.folders[1].confirmed, JSON.stringify(yes.ok?.folders));
    const byName = await tryIt({ ...base, allowPlainFtp: true, url: "one.test" });
    check("the folder named after the domain comes first", byName.ok?.folders[0].path === "/domains/one.test/public_html", JSON.stringify(byName));
    const wrong = await tryIt({ ...base, allowPlainFtp: true, password: "hunter2-wrong" });
    check("a wrong password is explained without repeating it", wrong.problem === "login" && !wrong.message.includes("hunter2"), JSON.stringify(wrong));
    await plain.close();
    web.close();

    const cpanel = path.join(tmp, "cpanel");
    put(cpanel, { "public_html/index.html": "main", "public_html/blog.test/index.php": "blog", "mail/x": "", "etc/x": "" });
    const sftp = await startSftpServer({ port: await freePort(), root: cpanel });
    const sport = sftp.address?.().port ?? sftp.port;
    const viaSsh = await tryIt({ host: "127.0.0.1", port: sport, username: "demo", password: "secret" });
    check("only the port is known: SFTP is found", viaSsh.ok?.protocol === "sftp" && viaSsh.ok.folders[0].path === "/public_html", JSON.stringify(viaSsh));
    const addon = await tryIt({ host: "127.0.0.1", port: sport, username: "demo", password: "secret", url: "https://www.blog.test" });
    check("an addon domain inside public_html is found", addon.ok?.folders[0].path === "/public_html/blog.test", JSON.stringify(addon));
    const sshWrong = await tryIt({ host: "127.0.0.1", port: sport, username: "demo", password: "nope", protocol: "sftp" });
    check("a wrong SSH password is a login problem", sshWrong.problem === "login", JSON.stringify(sshWrong));
    await sftp.close();
    const again = await startSftpServer({ port: sport, root: cpanel });
    const moved = await tryIt({ host: "127.0.0.1", port: sport, username: "demo", password: "secret", protocol: "sftp" });
    check("a changed host key stops, with the way out", moved.problem === "hostkey" && /coolftp site trust 127\.0\.0\.1/.test(moved.message), JSON.stringify(moved));
    const trust = await run(process.env.COOLFTP_HOME, tmp, ["--json", "site", "trust", "127.0.0.1"]);
    check("site trust takes a host name", trust.json?.forgot === true && (await tryIt({ host: "127.0.0.1", port: sport, username: "demo", password: "secret", protocol: "sftp" })).ok, trust.all);
    await again.close();

    const chroot = path.join(tmp, "chroot");
    put(chroot, { "index.html": "x", "images/a.png": "p" });
    const inside = await ftpServer(chroot);
    const direct = await tryIt({ host: "127.0.0.1", port: inside.port, username: "demo", password: "secret", protocol: "ftp" });
    check("a login that opens inside the web folder", direct.ok?.folders[0]?.path === "/", JSON.stringify(direct));
    await inside.close();
    const dead = await tryIt({ host: "127.0.0.1", port: await freePort(), username: "a", password: "b" });
    check("a server that does not answer", dead.problem === "unreachable", JSON.stringify(dead));
    const dns = await tryIt({ host: "no-such-host.invalid", username: "a", password: "b" });
    check("a misspelled server name", dns.problem === "address", JSON.stringify(dns));

    let tls;
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "2", "-subj", "/CN=127.0.0.1"], { cwd: tmp, stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
      tls = { key: fs.readFileSync(path.join(tmp, "key.pem")), cert: fs.readFileSync(path.join(tmp, "cert.pem")) };
    } catch {
      console.log("  SKIP  FTPS (no openssl to make a certificate with)");
    }
    if (tls) {
      const secure = await ftpServer(cpanel, { tls });
      const enc = await tryIt({ host: "127.0.0.1", port: secure.port, username: "demo", password: "secret", protocol: "ftps" });
      check("encrypted FTP is used when offered", enc.ok?.protocol === "ftps" && enc.ok.folders[0].path === "/public_html", JSON.stringify(enc));
      await secure.close();
    }
  },

  "setup page": async (check) => {
    const tmp = tmpDir("form");
    const home = path.join(tmp, "home");
    const server = path.join(tmp, "server");
    put(server, { "public_html/index.html": "x" });
    const ftp = await ftpServer(server, { password: "pa ss<w>ord" });
    const m = mcp(home, tmp);
    const said = [];
    const call = async (...a) => {
      const r = await m.call(...a);
      said.push(r.text);
      return r;
    };
    await m.start();
    const tool = (await m.tools()).find((t) => t.name === "coolftp_add_site");
    check("the tool has no password argument", tool && !Object.keys(tool.inputSchema.properties).some((k) => /pass|secret|key/i.test(k)), JSON.stringify(tool?.inputSchema.properties));
    const none = await call("coolftp_deploy", { cwd: tmp });
    check("a deploy without a site gets an explanation", none.isError);

    const open = await call("coolftp_add_site", { name: "demo", hosting: "cpanel" });
    const url = open.json?.form;
    check("it answers with the page while the user types", open.json?.status === "waiting for the user" && /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}$/.test(url), open.text);
    const u = new URL(url);
    const page = await (await fetch(url)).text();
    check("the page loads and is prefilled", page.includes("Connect your website") && page.includes('"name":"demo"'));
    check("no em dash and no outside address in the page", !page.includes("\u2014") && !/https?:\/\/(?!example\.com|127)/.test(page.replace(/placeholder="[^"]*"/g, "")));
    const post = (action, body, headers = {}, at = url) => fetch(`${at}/${action}`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin, ...headers }, body: JSON.stringify(body) });
    check("a wrong token is not found", (await fetch(`${u.origin}/${"x".repeat(32)}`)).status === 404 && (await fetch(u.origin)).status === 404);
    check("another site cannot post to it", (await post("connect", {}, { origin: "https://evil.example" })).status === 403);
    const rebound = await new Promise((resolve) => http.get({ host: "127.0.0.1", port: u.port, path: u.pathname, headers: { host: `evil.example:${u.port}` } }, (r) => resolve(r.statusCode)));
    check("another host name is refused", rebound === 404, String(rebound));
    check("saving before connecting is refused", /Connect first/.test((await (await post("save", { name: "demo", folder: "/" })).json()).error));

    const details = { server: "127.0.0.1", port: String(ftp.port), protocol: "ftps", username: "demo", password: "pa ss<w>ord", hosting: "cpanel", url: "" };
    const plain = await (await post("connect", details)).json();
    check("unencrypted FTP asks first", plain.problem === "plain-only", JSON.stringify(plain));
    const bad = await (await post("connect", { ...details, allowPlain: true, password: "wrong" })).json();
    check("a wrong password is explained", bad.problem === "login", JSON.stringify(bad));
    const again = await call("coolftp_add_site");
    check("the tool reports how the last try went", again.json?.form === url && /did not accept/.test(again.json.lastTry), again.text);
    const good = await (await post("connect", { ...details, allowPlain: true })).json();
    check("connects and finds the folder", good.ok && good.folders[0].path === "/public_html" && good.name === "demo", JSON.stringify(good));
    check("the answer does not carry the password", !JSON.stringify(good).includes("pa ss"));
    const saved = await (await post("save", { name: "demo", folder: "/public_html" })).json();
    check("saves", saved.ok, JSON.stringify(saved));
    const done = await call("coolftp_add_site");
    check("the tool then returns the saved site", done.json?.status === "saved" && done.json.site.name === "demo" && done.json.site.remoteRoot === "/public_html" && done.json.site.hasPassword === true, done.text);
    const test = await run(home, tmp, ["--json", "site", "test", "demo"]);
    check("the saved site works, odd characters included", test.json?.ok === true, test.all);
    check("the password never reached the tool's answers", !said.join("\n").includes("pa ss"));

    const free = await call("coolftp_add_site", { name: "second" });
    check("the Free limit is said before the form opens", free.json?.status === "not started" && /one payment/.test(free.json.reason), free.text);
    const edit = await call("coolftp_add_site", { name: "demo" });
    const eu = edit.json?.form;
    const epost = async (action, body) => (await post(action, body, { origin: new URL(eu).origin }, eu)).json();
    const other = await ftpServer(server, { password: "whatever" });
    const steal = await epost("connect", { ...details, port: String(other.port), server: "localhost", password: "", allowPlain: true });
    check("a saved password is not sent to a different server", /Type the password/.test(steal.error ?? ""), JSON.stringify(steal));
    const keep = await epost("connect", { ...details, password: "", protocol: "ftp" });
    check("editing can keep the saved password", keep.ok === true, JSON.stringify(keep));
    await epost("save", { name: "demo", folder: "/" });
    const sites = (await run(home, tmp, ["--json", "site", "list"])).json;
    check("the edit is saved over the same site", sites.length === 1 && sites[0].remoteRoot === "/" && sites[0].hasPassword && (await run(home, tmp, ["--json", "site", "test", "demo"])).json?.ok, JSON.stringify(sites));
    await call("coolftp_add_site");

    const third = await call("coolftp_add_site", { name: "demo" });
    await (await fetch(`${third.json.form}/cancel`, { method: "POST", headers: { "content-type": "application/json", origin: new URL(third.json.form).origin }, body: "{}" })).json();
    m.child.stdin.end();
    const code = await new Promise((r) => {
      const t = setTimeout(() => r("still running"), 5000);
      m.child.on("close", (c) => (clearTimeout(t), r(c)));
    });
    check("the form does not keep the server process alive", code !== "still running", String(code));
    m.child.kill();
    await other.close();

    // The same page from the command line, which exits right after the save.
    const cli = spawn(process.execPath, [CLI, "--direct", "--json", "site", "add", "--browser"], { cwd: tmp, env: { ...process.env, COOLFTP_HOME: path.join(tmp, "home2"), COOLFTP_NO_BROWSER: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    cli.stdout.on("data", (d) => (out += d));
    const link = await new Promise((r) => cli.stderr.on("data", (d) => /(http:\S+)/.test(d) && r(/(http:\S+)/.exec(d)[1])));
    const lpost = async (action, body) => (await post(action, body, { origin: new URL(link).origin }, link)).json().catch((e) => ({ error: e.message }));
    await lpost("connect", { ...details, allowPlain: true });
    const answered = await lpost("save", { name: "from the page", folder: "/public_html" }).catch((e) => ({ error: e.message }));
    const exit = await new Promise((r) => cli.on("close", r));
    check("site add --browser answers the page before it exits", answered.ok === true && exit === 0 && JSON.parse(out).name === "from the page", JSON.stringify(answered) + out);
    await ftp.close();
  },

  "questions in the terminal": async (check) => {
    const tmp = tmpDir("ask");
    const home = path.join(tmp, "home");
    const server = path.join(tmp, "server");
    const P = path.join(tmp, "site");
    fs.mkdirSync(P);
    put(server, { "public_html/index.html": "x" });
    const sftp = await startSftpServer({ port: await freePort(), root: server });
    const port = String(sftp.address?.().port ?? sftp.port);
    const flagless = await run(home, P, ["--json", "site", "add"]);
    check("without a terminal it says what is needed", flagless.code === 1 && /--host and --user/.test(flagless.json.error), flagless.all);
    // host picker, address, server, user, wrong password, then server and user again, right password, folder, name, link
    const r = await answer(home, P, ["site", "add", "--port", port, "--protocol", "sftp"], ["10", "", "127.0.0.1", "demo", "wrong-one", "", "", "secret", "1", "My Site", "y"]);
    const site = (await run(home, P, ["--json", "site", "list"])).json[0];
    check("a wrong password can be retried, then it saves", r.code === 0 && /did not accept/.test(r.all) && site?.name === "My Site" && site.remoteRoot === "/public_html" && site.protocol === "sftp", r.all);
    check("typed passwords are not echoed", !r.all.includes("wrong-one") && !r.all.includes("secret") && r.all.includes("My Site"), r.all);
    check("the folder is linked when asked", JSON.parse(fs.readFileSync(path.join(P, ".coolftp.json"), "utf8")).site === "My Site");
    const stop = await run(path.join(tmp, "home2"), P, ["site", "add"], { input: "11\n", env: { COOLFTP_ASK: "1" } });
    check("stopping half way saves nothing", stop.code === 1 && /Nothing was saved/.test(stop.all) && !fs.existsSync(path.join(tmp, "home2", "sites.json")), stop.all);
    const script = await run(path.join(tmp, "home3"), P, ["--json", "site", "add", "ci", "--host", "127.0.0.1", "--port", port, "--user", "demo", "--password-stdin", "--root", "/public_html"], { input: "secret\n" });
    check("--password-stdin for scripts", script.json?.hasPassword === true && (await run(path.join(tmp, "home3"), P, ["--json", "site", "test", "ci"])).json?.ok, script.all);
    await sftp.close();
  },

  "update notice": async (check) => {
    const tmp = tmpDir("update");
    const home = path.join(tmp, "home");
    let hits = 0;
    let seen = {};
    let answer = JSON.stringify({ version: "99.1.0" });
    const srv = http.createServer((req, res) => {
      hits++;
      seen = { ...req.headers, url: req.url };
      res.end(answer);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const env = { COOLFTP_NO_UPDATE_CHECK: "", CI: "", COOLFTP_UPDATE_URL: `http://127.0.0.1:${srv.address().port}/latest` };
    const status = await run(home, tmp, ["--json", "status"], { env });
    check("status reports a newer version", status.json?.update?.latest === "99.1.0" && /npm i -g/.test(status.json.update.how), status.all);
    await run(home, tmp, ["--json", "status"], { env });
    check("asked at most once a day", hits === 1, String(hits));
    check("the request says nothing about the user", seen["user-agent"] === "coolftp" && seen.url === "/latest" && !JSON.stringify(seen).includes(os.userInfo().username), JSON.stringify(seen));
    const off = await run(path.join(tmp, "h2"), tmp, ["--json", "status"], { env: { ...env, COOLFTP_NO_UPDATE_CHECK: "1" } });
    check("it can be turned off", off.json && !off.json.update && hits === 1);
    answer = "<html>login to wifi</html>";
    const junk = await run(path.join(tmp, "h3"), tmp, ["--json", "status"], { env });
    check("a nonsense answer is ignored", junk.code === 0 && !junk.json.update, junk.all);
    answer = JSON.stringify({ version: "99.2.0" });
    const m = mcp(path.join(tmp, "h4"), tmp, { ...env, COOLFTP_PLUGIN_VERSION: "0.4.0" });
    await m.start();
    const s = await m.call("coolftp_status", {});
    check("inside the plugin it is about the plugin", s.json?.update?.what === "plugin" && s.json.update.current === "0.4.0" && /\/plugin/.test(s.json.update.how), s.text);
    m.child.kill();
    srv.close();
  },

  "an older desktop app is open": async (check) => {
    const tmp = tmpDir("hub");
    const home = path.join(tmp, "home");
    const server = path.join(tmp, "server");
    const web = path.join(server, "public_html");
    const P = path.join(tmp, "site");
    fs.mkdirSync(web, { recursive: true });
    put(P, { "index.html": "a", "b.html": "b", "dump.sql": "x" });
    const ftp = await ftpServer(server);
    await run(home, P, ["site", "add", "demo", "--host", "127.0.0.1", "--port", String(ftp.port), "--user", "demo", "--password", "secret", "--protocol", "ftp", "--root", "/public_html"]);
    await run(home, P, ["init", "demo"]);
    const planned = (await run(home, P, ["--json", "diff"])).json.plan;
    let version = "0.2.0";
    const calls = [];
    const hub = http.createServer((req, res) => {
      if (req.url === "/ping") return res.end(JSON.stringify({ version }));
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const c = JSON.parse(body);
        calls.push(c);
        const { warnings: _w, ...plan } = planned;
        const size = (f) => ({ size: fs.statSync(path.join(P, f)).size, mtime: 0, hash: "" });
        const result = c.method === "diff" ? { plan, local: { "index.html": size("index.html"), "b.html": size("b.html"), "dump.sql": size("dump.sql") }, remoteRoot: "/public_html", site: { name: "demo" }, project: { root: P, localDir: P, config: { site: "demo" } } } : { plan, site: "demo", remoteRoot: "/public_html", dryRun: false, urls: [] };
        res.end(JSON.stringify({ result }) + "\n");
      });
    });
    await new Promise((r) => hub.listen(0, "127.0.0.1", r));
    fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify({ port: hub.address().port, token: "t", pid: 1, startedAt: "" }));
    const cf = (...a) => run(home, P, ["--json", ...a], { direct: false });
    const one = await cf("deploy", "index.html");
    check("chosen files never go through an app that would send everything", one.code === 0 && !calls.some((c) => c.method === "deploy") && fs.existsSync(path.join(web, "index.html")) && !fs.existsSync(path.join(web, "b.html")), one.all + JSON.stringify(calls));
    const del = await cf("deploy", "index.html", "--delete");
    check("with --delete, which needs the app's approval, it is refused", del.code === 1 && /Update it/.test(del.json.error) && !calls.some((c) => c.method === "deploy"), del.all);
    const all = await cf("deploy");
    check("a private file is held before the older app is asked", all.code === 1 && /dump\.sql/.test(all.json.error) && !calls.some((c) => c.method === "deploy"), all.all);
    check("a preview through it still shows the warning", (await cf("diff")).json?.plan.warnings?.[0].kind === "private");
    await cf("deploy", "--yes");
    check("after a yes the app does the deploy", calls.filter((c) => c.method === "deploy").length === 1);
    version = "0.3.0";
    calls.length = 0;
    await cf("deploy", "index.html");
    check("a current app gets the chosen files itself", calls.length === 1 && calls[0].args.options.only[0] === "index.html", JSON.stringify(calls));
    hub.close();
    await ftp.close();
  },

  "a repacked image is not an old copy": async (check) => {
    const tmp = tmpDir("repack");
    const server = path.join(tmp, "server");
    const web = path.join(server, "public_html");
    const P = path.join(tmp, "site");
    const home = path.join(tmp, "home");
    // Enough of each format for its size in pixels to be read, and a body that differs per version.
    const png = (w, h, body) => {
      const b = Buffer.alloc(33);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b);
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return Buffer.concat([b, Buffer.from(body)]);
    };
    const jpg = (w, h, body) => Buffer.concat([Buffer.from("ffd8ffe000040000ffc0000b08", "hex"), Buffer.from([h >> 8, h & 255, w >> 8, w & 255]), Buffer.from("01011100", "hex"), Buffer.from(body)]);
    const webp = (w, h, body) => {
      const b = Buffer.alloc(30);
      b.write("RIFF", 0, "latin1");
      b.write("WEBPVP8X", 8, "latin1");
      b.writeUIntLE(w - 1, 24, 3);
      b.writeUIntLE(h - 1, 27, 3);
      return Buffer.concat([b, Buffer.from(body)]);
    };
    fs.mkdirSync(web, { recursive: true });
    put(P, { "index.html": "<h1>v1</h1>", "a.png": png(40, 20, "one"), "b.jpg": jpg(640, 480, "one"), "c.webp": webp(300, 200, "one"), "s.css": "body{color:blue}" });

    // A stand-in for a CDN. `answer` decides what a request gets: (path, file bytes, has a query) => [bytes, headers].
    let answer = (_p, data) => [data];
    const cdn = http.createServer((req, res) => {
      const [p, query] = req.url.split("?");
      const file = path.join(web, p.endsWith("/") ? p + "index.html" : p);
      const data = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (!data) return res.writeHead(404).end();
      const [body, headers = {}] = answer(p, data, Boolean(query));
      res.writeHead(200, headers).end(body);
    });
    await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
    const image = (p) => /\.(png|jpg|webp)$/.test(p);
    const repack = (data) => Buffer.concat([data, Buffer.from("repacked")]);

    const ftp = await ftpServer(server);
    const cf = (...a) => run(home, P, ["--json", ...a]);
    const seen = (r) => Object.fromEntries((r.json?.verify ?? r.json).checks.filter((c) => c.content).map((c) => [path.posix.basename(c.url), c.content]));
    const stale = (r) => (r.json?.verify ?? r.json).stale;
    await cf("site", "add", "demo", "--host", "127.0.0.1", "--port", String(ftp.port), "--user", "demo", "--password", "secret", "--protocol", "ftp", "--root", "/public_html");
    await cf("init", "demo", "--url", `http://127.0.0.1:${cdn.address().port}`);

    answer = (p, data) => [image(p) ? repack(data) : data];
    const first = await cf("deploy");
    check("images the host repacks are live, not old", stale(first) === 0 && ["a.png", "b.jpg", "c.webp"].every((f) => seen(first)[f] === "repacked") && seen(first)["s.css"] === "match", JSON.stringify(first.json?.verify) + first.stderr);
    check("the terminal says so and ends on live", /a\.png.*live, repacked by your host/.test(first.stderr) && !/old copy/.test(first.all), first.all);
    answer = (p, data, query) => [image(p) ? repack(data) : data, image(p) ? { "x-hcdn-cache-status": query ? "MISS" : "HIT", age: query ? "0" : "89" } : {}];
    check("also once the repacked image itself sits in the cache", stale(await cf("verify")) === 0);
    answer = (p, data) => [p.endsWith(".css") ? repack(data) : data];
    check("a stylesheet with other bytes is still reported", stale(await cf("verify")) === 1);

    // Real old copies, one kind of cache at a time.
    const v1 = Object.fromEntries(["a.png", "b.jpg", "c.webp"].map((f) => ["/" + f, fs.readFileSync(path.join(P, f))]));
    put(P, { "a.png": png(40, 20, "two"), "b.jpg": jpg(640, 480, "two"), "c.webp": webp(300, 200, "two") });
    answer = (p, data, query) => [v1[p] && !query ? repack(v1[p]) : image(p) ? repack(data) : data];
    const old = await cf("deploy", "a.png", "b.jpg", "c.webp");
    check("an old repacked copy in a cache is an old copy", stale(old) === 3, JSON.stringify(old.json?.verify));
    answer = (p, data) => [v1[p] ? repack(v1[p]) : data, { "x-cache": "HIT" }];
    check("so is one from a cache that ignores the question mark and says it answered", stale(await cf("verify")) === 3);
    put(P, { "a.png": png(40, 20, "three") });
    const second = png(40, 20, "two");
    answer = (p, data) => [p === "/a.png" ? second : data];
    const silent = await cf("deploy", "a.png");
    check("and one that says nothing, when it serves the version from before", stale(silent) === 1, JSON.stringify(silent.json?.verify));
    answer = (p, data) => [p === "/a.png" ? png(80, 40, "other") : data];
    check("an image of another size is not the one that was sent", stale(await cf("verify")) === 1);
    answer = (p, data) => [data];
    await new Promise((r) => setTimeout(r, 1100));
    put(P, { "a.png": png(40, 20, "edited, not deployed") });
    check("a local edit that was not deployed is not called repacked", seen(await cf("verify"))["a.png"] === "stale");

    // Undo: the server goes back, the local files do not.
    put(P, { "a.png": png(40, 20, "three"), "s.css": "body{color:red}" });
    await cf("deploy", "s.css");
    const undo = await cf("undo");
    check("undo is checked against the version it put back", fs.readFileSync(path.join(web, "s.css"), "utf8") === "body{color:blue}" && stale(undo) === 0 && seen(undo)["s.css"] === "match", JSON.stringify(undo.json?.verify));
    check("a later check does not call the restored version old", stale(await cf("verify")) === 0);
    answer = (p, data) => [p === "/s.css" ? "body{color:red}" : data];
    await cf("deploy", "s.css");
    const undo2 = await cf("undo");
    check("undo still notices a cache that kept the undone version", stale(undo2) === 1, JSON.stringify(undo2.json?.verify));
    cdn.close();
    await ftp.close();
  },
};

(async () => {
  const names = Object.keys(suites).filter((n) => !only || n.includes(only));
  await Promise.all(
    names.map(async (name) => {
      const lines = [];
      const check = (what, ok, extra) => {
        if (!ok) failures++;
        lines.push(`  ${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra ? "  " + String(extra).slice(0, 900) : ""}`);
      };
      try {
        await suites[name](check);
      } catch (e) {
        failures++;
        lines.push(`  FAIL  exception: ${e.stack}`);
      }
      console.log(`${name}\n${lines.join("\n")}`);
    }),
  );
  // Kept after a failure, to look into.
  if (!failures) for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
})();
