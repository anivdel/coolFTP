/**
 * The page startSetup serves. One file, no outside requests: the content security policy only
 * lets it talk to the server it came from. Everything shown is set as text, never as HTML.
 */
export function setupPage(nonce: string, start: unknown): string {
  const data = JSON.stringify(start).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect your website · coolFTP</title>
<style nonce="${nonce}">
:root { color-scheme: dark; --bg: #0b0f17; --card: #101623; --field: #0c121d; --line: #2a3850; --text: #e6edf7; --muted: #94a3bd; --cyan: #38bdf8; --sky: #93c5fd; --accent: #2563eb; --green: #34d399; --yellow: #fbbf24; --red: #fb7185; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; padding: 40px 16px; color: var(--text); font: 15px/1.5 "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif; background: radial-gradient(1000px 500px at 20% -10%, #0c1a3a 0%, transparent 60%), radial-gradient(800px 460px at 100% 0%, #0b2a3a 0%, transparent 55%), var(--bg); }
main { max-width: 520px; margin: 0 auto; }
.brand { font-weight: 700; font-size: 18px; letter-spacing: -0.2px; margin-bottom: 20px; }
.brand span { color: var(--cyan); }
h1 { font-size: 26px; line-height: 1.2; letter-spacing: -0.4px; margin: 0 0 8px; text-wrap: balance; }
p { margin: 0 0 16px; }
.muted { color: var(--muted); }
.card { background: var(--card); border: 1px solid #1f2a3d; border-radius: 14px; padding: 24px; }
label, legend { display: block; font-weight: 600; margin: 0 0 6px; padding: 0; }
.row { margin-bottom: 18px; }
.hint { color: var(--muted); font-size: 13.5px; margin: 6px 0 0; }
input:not([type=radio]):not([type=checkbox]), select { width: 100%; font: inherit; color: inherit; background: var(--field); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
input::placeholder { color: #64728c; }
input:focus-visible, select:focus-visible, button:focus-visible, summary:focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px; }
.pass { position: relative; }
.pass input { padding-right: 68px !important; }
.pass button { position: absolute; right: 6px; top: 6px; background: none; border: 0; color: var(--sky); font: inherit; font-size: 13.5px; padding: 5px 8px; cursor: pointer; border-radius: 6px; }
.where { background: #0c1a30; border: 1px solid #1c3557; border-radius: 8px; padding: 10px 12px; font-size: 14px; margin-top: 8px; }
details { margin-bottom: 18px; }
summary { cursor: pointer; color: var(--sky); border-radius: 6px; }
details .row:first-of-type { margin-top: 14px; }
.two { display: grid; grid-template-columns: 1fr 110px; gap: 12px; }
.primary { width: 100%; font: inherit; font-weight: 650; color: #fff; background: var(--accent); border: 0; border-radius: 9px; padding: 12px 16px; cursor: pointer; }
.primary:hover { background: #1d58d8; }
.primary[disabled] { opacity: .6; cursor: default; }
.link { background: none; border: 0; color: var(--sky); font: inherit; cursor: pointer; padding: 6px 0; margin-top: 10px; border-radius: 6px; }
.msg { border-radius: 8px; padding: 11px 13px; margin-bottom: 16px; border: 1px solid; overflow-wrap: anywhere; }
.bad { background: #2a1420; border-color: #6b2a3c; }
.good { background: #0d2720; border-color: #1f5a48; }
.steps { font-size: 13.5px; color: var(--muted); margin: 12px 0 0; padding: 0; list-style: none; }
.folder { display: flex; gap: 11px; align-items: flex-start; border: 1px solid var(--line); border-radius: 9px; padding: 11px 13px; margin-bottom: 8px; font-weight: 400; cursor: pointer; }
.folder:has(input:checked) { border-color: var(--cyan); background: #0c1a30; }
.folder input { margin-top: 5px; accent-color: var(--cyan); }
.folder code { font: 14px "Cascadia Code", Consolas, "SF Mono", monospace; overflow-wrap: anywhere; }
.folder small { display: block; color: var(--muted); font-size: 13px; }
.folder small.yes { color: var(--green); }
fieldset { border: 0; padding: 0; margin: 0 0 18px; }
.check { display: flex; gap: 10px; align-items: flex-start; font-weight: 400; margin: 10px 0 0; }
.check input { margin-top: 5px; accent-color: var(--cyan); }
.safe { font-size: 13.5px; color: var(--muted); margin: 18px 2px 0; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <div class="brand">cool<span>FTP</span></div>

  <section id="details">
    <h1 id="title">Connect your website</h1>
    <p class="muted">Enter the login your web host gave you. coolFTP finds the right connection and folder for you.</p>
    <form class="card" id="form" novalidate>
      <div class="msg bad" id="error" role="alert" hidden></div>
      <div class="row">
        <label for="hosting">Who hosts your site?</label>
        <select id="hosting"></select>
        <div class="where" id="where" hidden></div>
      </div>
      <div class="row">
        <label for="url">Website address</label>
        <input id="url" autocomplete="off" spellcheck="false" placeholder="https://example.com">
        <p class="hint">Used to check that each upload really went live.</p>
      </div>
      <div class="row">
        <label for="server">Server name</label>
        <input id="server" autocomplete="off" spellcheck="false" autocapitalize="off">
      </div>
      <div class="row">
        <label for="username">Username</label>
        <input id="username" autocomplete="off" spellcheck="false" autocapitalize="off">
      </div>
      <div class="row">
        <label for="password">Password</label>
        <div class="pass"><input id="password" type="password" autocomplete="off"><button type="button" id="show" aria-pressed="false">Show</button></div>
        <p class="hint" id="keep" hidden>Leave empty to keep the saved password.</p>
      </div>
      <details id="more">
        <summary>More options (SSH key, port)</summary>
        <div class="row">
          <label for="key">SSH private key file</label>
          <input id="key" autocomplete="off" spellcheck="false" placeholder="~/.ssh/id_ed25519">
          <p class="hint">Instead of a password, on servers that use keys.</p>
        </div>
        <div class="row">
          <label for="passphrase">Key passphrase</label>
          <input id="passphrase" type="password" autocomplete="off">
        </div>
        <div class="row two">
          <div>
            <label for="protocol">Connection</label>
            <select id="protocol"><option value="">Find it for me</option><option value="sftp">SFTP (SSH)</option><option value="ftps">FTPS (encrypted FTP)</option></select>
          </div>
          <div>
            <label for="port">Port</label>
            <input id="port" inputmode="numeric" autocomplete="off" placeholder="auto">
          </div>
        </div>
      </details>
      <label class="check row" id="plainRow" hidden><input type="checkbox" id="allowPlain"><span>Connect without encryption. My password can be read by others on the network.</span></label>
      <button class="primary" id="connect" type="submit">Connect</button>
      <ul class="steps" id="steps" aria-live="polite" hidden></ul>
    </form>
    <p class="safe" id="safe"></p>
  </section>

  <section id="choose" hidden>
    <h1>Connected</h1>
    <p class="muted" id="via"></p>
    <form class="card" id="saveForm" novalidate>
      <div class="msg bad" id="saveError" role="alert" hidden></div>
      <fieldset>
        <legend>Which folder is your website in?</legend>
        <div id="folders"></div>
        <label class="folder"><input type="radio" name="folder" value="" id="otherPick"><span>Another folder</span></label>
        <input id="otherFolder" aria-label="Another folder" autocomplete="off" spellcheck="false" placeholder="/public_html" hidden>
      </fieldset>
      <div class="row">
        <label for="name">Name for this site</label>
        <input id="name" autocomplete="off" maxlength="80">
      </div>
      <button class="primary" id="save" type="submit">Save site</button>
      <button class="link" type="button" id="back">Change the login details</button>
    </form>
  </section>

  <section id="done" hidden>
    <h1>Your site is connected</h1>
    <div class="msg good" id="doneText"></div>
    <p>You can close this tab and go back to where you started. If you came from Claude, tell it you are done.</p>
  </section>
</main>
<script nonce="${nonce}">
"use strict";
const start = ${data};
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\\/$/, "");
const post = async (action, body) => {
  try {
    const r = await fetch(base + "/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return await r.json();
  } catch {
    return { error: "This form is no longer running. Close the tab and start again from where you opened it." };
  }
};
const say = (box, message) => { box.textContent = message || ""; box.hidden = !message; if (message) box.scrollIntoView({ block: "nearest" }); };
const show = (id) => { for (const s of ["details", "choose", "done"]) $(s).hidden = s !== id; scrollTo(0, 0); };

const pick = $("hosting");
pick.append(new Option("Choose your host", ""));
for (const p of start.presets) pick.append(new Option(p.name, p.id));
const v = start.values;
pick.value = v.hosting;
if (!pick.value) pick.value = "";
for (const id of ["url", "server", "username", "key", "port"]) $(id).value = v[id];
if (v.protocol === "ftp") $("protocol").append(new Option("Plain FTP (not encrypted)", "ftp"));
$("protocol").value = v.protocol;
if (start.editing) $("title").textContent = "Update " + start.editing;
$("keep").hidden = !v.hasPassword;
$("more").open = Boolean(v.key);
$("safe").textContent = "Your password is saved " + (start.encrypted ? "encrypted " : "") + "on this computer and sent only to your server. It does not go through the chat.";

const hostChanged = () => {
  const p = start.presets.find((x) => x.id === pick.value);
  $("where").textContent = p ? p.where : "";
  $("where").hidden = !p;
  $("server").placeholder = p ? p.hostHint : "ftp.example.com";
  $("username").placeholder = p ? p.userHint : "";
};
pick.addEventListener("change", hostChanged);
hostChanged();
const label = () => { const s = $("server").value.trim(); $("connect").textContent = s ? "Connect to " + s : "Connect"; };
// A yes to sending the password unencrypted is a yes for that server only.
$("server").addEventListener("input", () => { label(); $("allowPlain").checked = false; $("plainRow").hidden = true; });
label();
$("show").addEventListener("click", () => {
  const hidden = $("password").type === "password";
  $("password").type = hidden ? "text" : "password";
  $("show").textContent = hidden ? "Hide" : "Show";
  $("show").setAttribute("aria-pressed", String(hidden));
});

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const need = [["server", "Type the server name your host gave you."], ["username", "Type the username your host gave you."]].find(([id]) => !$(id).value.trim());
  if (need) { say($("error"), need[1]); $(need[0]).focus(); return; }
  say($("error"), "");
  $("connect").disabled = true;
  $("connect").textContent = "Connecting…";
  $("steps").replaceChildren();
  $("steps").hidden = false;
  const poll = setInterval(async () => {
    try {
      const { notes } = await (await fetch(base + "/notes")).json();
      $("steps").replaceChildren(...notes.map((n) => { const li = document.createElement("li"); li.textContent = n; return li; }));
    } catch {}
  }, 500);
  const r = await post("connect", {
    hosting: pick.value, url: $("url").value, server: $("server").value, username: $("username").value, password: $("password").value,
    key: $("key").value, passphrase: $("passphrase").value, protocol: $("protocol").value, port: $("port").value, allowPlain: $("allowPlain").checked,
  });
  clearInterval(poll);
  $("connect").disabled = false;
  $("steps").hidden = true;
  label();
  if (r.error) {
    say($("error"), r.error + (r.problem === "plain-only" ? " To connect anyway, tick the box above the Connect button." : ""));
    $("plainRow").hidden = r.problem !== "plain-only";
    if (r.problem === "login") $("password").focus();
    if (r.problem === "address") $("server").focus();
    return;
  }
  chooseFolder(r);
});

function chooseFolder(r) {
  const how = { sftp: "SFTP", ftps: "encrypted FTP", ftp: "plain FTP, not encrypted" }[r.protocol];
  $("via").textContent = "Logged in to " + r.host + " over " + how + ".";
  const list = $("folders");
  list.replaceChildren();
  const known = r.folders.some((f) => f.path === v.folder);
  r.folders.forEach((f, i) => {
    const row = document.createElement("label");
    row.className = "folder";
    const radio = document.createElement("input");
    radio.type = "radio"; radio.name = "folder"; radio.value = f.path;
    radio.checked = known ? f.path === v.folder : i === 0;
    const words = document.createElement("span");
    const code = document.createElement("code");
    code.textContent = f.path;
    const small = document.createElement("small");
    small.textContent = f.confirmed ? "Your website is served from here" : f.entries === 0 ? "Empty" : (f.index ? "Has a home page, " : "") + f.entries + (f.entries === 1 ? " item" : " items");
    if (f.confirmed) small.className = "yes";
    words.append(code, small);
    row.append(radio, words);
    list.append(row);
  });
  if (!r.folders.length || (v.folder && start.editing && !known)) {
    $("otherPick").checked = true;
    $("otherFolder").value = v.folder || r.home;
  }
  other();
  $("name").value = r.name;
  $("name").readOnly = Boolean(start.editing);
  say($("saveError"), "");
  show("choose");
}
const other = () => { $("otherFolder").hidden = !$("otherPick").checked; };
$("saveForm").addEventListener("change", other);
$("back").addEventListener("click", () => show("details"));
$("saveForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const picked = document.querySelector("input[name=folder]:checked");
  const folder = picked && picked.value ? picked.value : $("otherFolder").value.trim();
  $("save").disabled = true;
  const r = await post("save", { name: $("name").value, folder });
  $("save").disabled = false;
  if (r.error) return say($("saveError"), r.error);
  $("password").value = "";
  $("passphrase").value = "";
  $("doneText").textContent = r.name + " is saved. Files go to " + folder + ".";
  show("done");
});
</script>
</body>
</html>
`;
}
