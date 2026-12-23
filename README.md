# coolFTP

**Let Claude deploy your site to your SFTP or FTP host, with undo and a check that it is actually live.** One line in Claude Code:

```
/plugin install coolftp --marketplace anivdel/coolFTP
```

Then say "set up coolFTP for this project" and "deploy this". Only files whose content changed go up, the git commit is recorded next to the deploy, the site is fetched afterward to prove it answers, and "undo that" puts the previous version back, no git needed. Works with any host that speaks SFTP or FTP: Hostinger, HostGator, Bluehost, GoDaddy, any cPanel box, your own VPS. Free for 1 site; [Pro](https://coolftp.com/#pro) ($49 once) unlocks unlimited sites. Website: [coolftp.com](https://coolftp.com).

The plugin, the `coolftp` CLI and the MCP server run on macOS, Linux and Windows with Node 18 or newer, and Cursor, Codex or any agent with a shell can drive them too. The Windows desktop app is an optional companion: with it open, you watch every agent call live and click to approve deletes, undos and rollbacks.

![The coolFTP desktop app after an agent deploy](docs/app.png)

With the desktop app open, agents ask before they delete anything:

![Approval dialog](docs/approval.png)

## Why

Every FTP client assumes a human is clicking. coolFTP assumes a human is watching and an agent is doing.

- **Hash-based deploys.** A manifest on the server records the SHA-256 of every deployed file. Timestamps lie; hashes do not.
- **Undo, no git needed.** Every deploy moves the files it overwrites or deletes into a backup folder on the server first. `coolftp undo` puts them back, even from a dirty tree.
- **Deploy history with git.** Each deploy stores the commit, branch, dirty flag, message, byte count, which agent ran it, and whether the site verified live.
- **One-command rollback.** `coolftp rollback` restores the previous live commit through a temporary git worktree.
- **Verification.** Give a site its public URL and every deploy fetches the changed pages, compares static files byte for byte with what you uploaded, and exits non-zero when the site does not answer. `coolftp verify` does the same on demand.
- **Live agent feed and approval dialog,** in the desktop app. Deletes, `--delete` deploys, rollbacks and undos wait for your click while the app is open. Deploys show as a progress card, and a Windows notification tells you how they ended.
- **Safety by default.** Pinned SSH host keys, passwords encrypted with your Windows account, a first-deploy guard that refuses to delete files it never uploaded, changed files swapped into place rather than overwritten, sizes confirmed by the server, resumable deploys.

## Install

The CLI and the MCP server run anywhere Node 18 or newer does: Windows, macOS, Linux, a headless box, CI.

```bash
npm i -g coolftp
coolftp --version
```

No install at all: `npx coolftp ...` runs the same thing.

The desktop app is Windows for now: the installer, a portable `.exe` and the Claude Desktop extension (`.mcpb`) are on the [download page](https://coolftp.com/docs.html#files) with their SHA-256s.

## Add a server

```bash
coolftp site add             # asks, one question at a time
coolftp site add --browser   # the same on a page in your browser
```

It asks who hosts the site and tells you where that host shows the login (Hostinger, Bluehost, GoDaddy, HostGator, Namecheap, SiteGround, DreamHost, IONOS, any cPanel, your own server). Then it tries the likely connections, encrypted ones only unless you agree otherwise, looks for the folder the website is in, and, when you gave the site's address, confirms that folder by fetching a file from it. Nothing is saved until the login worked. The password is typed hidden and never lands in your shell history. In Claude Code, ask Claude to add your server: the `coolftp_add_site` tool opens the same page, served from your computer on a one-time address, and Claude only learns the site's name, host and folder.

For scripts, give everything at once:

```bash
# SFTP with your existing ~/.ssh key or the ssh-agent
coolftp site add coolftp.com --host coolftp.com --user deploy --root /var/www/html

# FTPS with a password from a file or a secret store
coolftp site add oldhost --host ftp.oldhost.net --user me --protocol ftps --password-stdin --root /public_html < password.txt

coolftp site test coolftp.com
```

Or use the **Sites** button in the app. Sites live in `%USERPROFILE%\.coolftp\sites.json` on Windows and `~/.config/coolftp/sites.json` elsewhere. (Up to 0.1.4 the Windows folder was `%APPDATA%\coolftp`; the first run of a newer version copies it over, and later runs pick up sites and history an older coolFTP still saves there. `COOLFTP_HOME` overrides the folder.) On Windows, passwords in that file are encrypted with DPAPI under your account; on macOS and Linux they are stored as-is, in a file only your account can read, until a keychain backend lands, so prefer keys for SFTP there.

## Link a project and deploy

```bash
cd my-site
coolftp init coolftp.com --local-dir dist --build "npm run build"
coolftp diff                       # preview
coolftp deploy -m "first deploy"
coolftp deploy index.html css      # only these files, folders or patterns ("*.svg")
coolftp deploy --delete            # also remove remote files deleted locally
coolftp deploy --commit -m "msg"   # git add -A, git commit, then deploy
coolftp undo                       # put the previous versions back
coolftp verify                     # re-run the live checks
coolftp history
```

Exit codes: 0 deployed (and verified, when the site has a URL), 1 something failed before or during the upload, 3 the files landed but the live checks did not pass. `-q` drops progress and per-file output and keeps the result line, warnings, errors and the checks. Deploys of more than 20 files print one progress line every few seconds instead of a line per file, and long plans are summarised by folder.

`coolftp init` writes `.coolftp.json`:

```json
{ "site": "coolftp.com", "localDir": "dist", "build": "npm run build", "ignore": ["*.map"] }
```

Commit it. Add a `.coolftpignore` (gitignore syntax) for anything that must never go up, or let `coolftp ignore "*.mp4" /notes` write it. `.git`, `node_modules`, `.env*`, `*.log` and the coolFTP files are always excluded.

When a site's FTP root is not the web root (shared hosts often log you in one level above `public_html`), point the project at the right folder and tell coolFTP where it is served:

```bash
coolftp init myhost --remote-root /public_html --url https://example.com
```

Every command then works relative to that folder: `coolftp push js/app.js js/app.js`, `coolftp ls`, `coolftp stat`, `coolftp cat`, `coolftp rm` all resolve against `/public_html`, the same place `deploy` writes to. Paths starting with `/` are still absolute on the server. The `url` makes the changed-file URLs and the post-deploy check point at `https://example.com/js/app.js` rather than at the FTP path.

A push confirms the uploaded size with the server, reports any folder it had to create (with a warning when a single file opens a new top-level folder, which is what a stale `public_html/` prefix looks like), and records a file pushed inside the project's remote directory in the deploy manifest, so the next deploy does not send it again.

Git Bash rewrites arguments that start with `/` into Windows paths before any program sees them. coolFTP undoes that when it recognises the Git install prefix and refuses anything else that looks like a drive path, so `coolftp ls /public_html` works from Git Bash too. If you hit the refusal, use a relative path or set `MSYS_NO_PATHCONV=1`.

## Let Claude Code drive it

The coolFTP plugin is the one-step way: it starts the MCP server, teaches Claude how to deploy safely, adds `/coolftp:setup`, `/coolftp:deploy`, `/coolftp:undo` and `/coolftp:live`, and shows each deploy in a live panel beside the chat. In Claude Code:

```
/plugin install coolftp --marketplace anivdel/coolFTP
```

Answer `y` to add the marketplace, then pick a scope. In the Claude desktop app: + next to the prompt box, Plugins, Add marketplace `anivdel/coolFTP`, then add `coolftp`. It needs Node 18 or newer and nothing else; the desktop app is optional. Then say "set up coolFTP for this project". Details in [plugins/coolftp](plugins/coolftp).

### The MCP server by hand

For other MCP clients, or to wire Claude Code yourself without the plugin. With the CLI installed from npm, on macOS and Linux:

```bash
claude mcp add --scope user coolftp -- coolftp mcp
```

On Windows, npm installs `coolftp` as a `.cmd` shim, so go through `cmd`:

```bash
claude mcp add --scope user coolftp -- cmd /c coolftp mcp
```

Without a global install: `claude mcp add --scope user coolftp -- npx -y coolftp mcp` (again behind `cmd /c` on Windows). `--scope user` registers it for every project on the machine; drop it to register for the current project only.

Cursor, Windsurf and other MCP clients take the same server in their `mcp.json`:

```json
{ "mcpServers": { "coolftp": { "command": "coolftp", "args": ["mcp"] } } }
```

From a source checkout instead of npm, point at the built file:

```bash
claude mcp add coolftp -- node "C:\path\to\cool FTP\packages\cli\dist\coolftp.js" mcp
```

Tools exposed: `coolftp_add_site`, `coolftp_sites`, `coolftp_ignore`, `coolftp_license`, `coolftp_status`, `coolftp_init`, `coolftp_diff`, `coolftp_deploy`, `coolftp_undo`, `coolftp_verify`, `coolftp_rollback`, `coolftp_history`, `coolftp_ls`, `coolftp_stat`, `coolftp_read`, `coolftp_write`, `coolftp_upload`, `coolftp_download`, `coolftp_mkdir`, `coolftp_delete`, `coolftp_rename`, and for the database `coolftp_db_connect`, `coolftp_db_tables`, `coolftp_db_query`, `coolftp_db_undo`, `coolftp_db_history`, `coolftp_db_backup`, and on Windows, for snaps, `coolftp_snap_get`, `coolftp_snap_list`, `coolftp_snap_update`, `coolftp_snap_done`. Results are summarised for an agent: counts and a folder breakdown instead of thousands of paths, a `live` verdict on every deploy, and the transfer log collapsed after 20 files. The server checks on every call whether the desktop app is running, so the app can be opened and closed during a session.

## The owl: your site's database

```bash
coolftp db connect                          # finds the login in the site's own settings and connects
coolftp db tables                           # or: coolftp db tables orders
coolftp db query "SELECT * FROM orders" -n 20
coolftp db changes on                       # allow changes; off until a person says so
coolftp db query "UPDATE orders SET status = ? WHERE id = ?" -p paid 41
coolftp db undo
coolftp db backup -o before.sql
```

MySQL and MariaDB. The login comes from `wp-config.php`, `.env`, and the settings files of Joomla, Drupal, Magento, PrestaShop, OpenCart and hand-written PHP; it is stored encrypted on Windows and never shown, to you or to an agent. The way in is the site's SSH login where the host allows tunnels, a direct connection when it is encrypted and its certificate checks out, or, after you agree, a small helper file on the site with a random name that answers only coolFTP. `coolftp db remove` takes it off again.

Reads run in a read-only transaction. Before a change runs, the rows (or the table) it touches are saved on your computer, and `undo` puts them back, unless something changed them since: then it lists the conflicts and stops. What cannot be undone says so and asks first. So do changes without a `WHERE`, ones that match every row or more than 500, and `DROP` and `TRUNCATE`. In the app, the Database button beside Files shows the same thing with an Undo on every change, and with the app open an agent's risky changes wait for your click there. Reading is free; changes are part of Pro. PostgreSQL and SQLite sites are recognized but not opened yet.

## The magpie: show Claude your screen

Windows, with the desktop app open. In the app, click Snaps, then Turn on snaps. From then on: Print Screen, drag a box, say what you want, Enter. Claude Code starts on it in the project you picked, and a small card tells you how far it is, asks when there is a choice, and says when it is fixed.

- With the plugin, a snap starts Claude by itself. With the npm MCP server, Claude can keep `coolftp snaps wait --cwd <project>` running in the background, which ends when a snap comes; or just say "look at my snap".
- Claude gets only the box you draw. Tick "Whole screen too" when it helps to see where it sits, or click without drawing a box to send the whole screen.
- Snaps are off until you turn them on. The pictures stay on your computer, in `~/.coolftp/magpie`, until Claude opens one: then that picture is part of your chat with Claude, like any image you paste. While snaps are on, the plugin lets Claude use the four snap tools without asking each time.
- If Windows keeps Print Screen for its Snipping Tool, the app shows the setting to change and uses Ctrl + Alt + M until then.
- "Always ready" keeps coolFTP by the clock when you close the window, and starts it with Windows.
- `coolftp snaps` lists them.

Free sends snaps to one project, Pro to every project.

## Use it from the Claude Desktop app

The same MCP server ships as a Claude Desktop extension. Download it from [coolftp.com](https://coolftp.com/#download); open that file in Claude Desktop and hit Install. Claude gets the `coolftp_*` tools, and every call still routes through the desktop app while it is open, so deploys show up there and deletes, undos and rollbacks wait for your click. A chat has no working directory, so set **Default project folder** in the extension's settings or name the folder in the chat; a project's own `.coolftp.json` is found either way. The bundle is unsigned for now, which the install dialog points out.

## Safety rails for agent-driven deploys

- **Approval dialog.** While the desktop app is open, an agent call that deletes a path, deploys with `--delete`, rolls back, or undoes a deploy pops a dialog in the app and waits for your click. No answer within two minutes is a deny. There is a checkbox to auto-approve for the rest of the session.
- **A look at what goes up.** New files that look private (SSH and TLS keys, `.env` variants, database dumps, `config.php.bak`, archives in a backup folder) hold a deploy: nothing is sent until you ignore them (`coolftp ignore`), name the files you do want (`coolftp deploy index.html`), or say yes (`--yes`). Files your `.gitignore` leaves out are pointed out, and hold the deploy from 10 MB. Big uploads are announced. A file that is already live is not asked about again, and `"allow": ["data/*.sql"]` in `.coolftp.json` lets chosen ones through.
- **Edits made on the server.** Before overwriting, coolFTP checks the folders it writes to. A file that was changed there since the last deploy (in a hosting panel, by a CMS, by a colleague) is named in the plan, and its server version is kept so undo brings it back.
- **First-deploy delete guard.** Before a manifest exists on the server, `--delete` is refused if the target folder contains files coolFTP never uploaded. Pass `--delete-untracked` to override.
- **Undo.** Before a deploy overwrites or deletes a file, the live copy is renamed into `.coolftp/backup/<deployId>/` on the server, so nothing extra is transferred. `coolftp undo` restores those versions, removes the files that deploy added, and is itself undoable; `--dry-run` shows the work first, `--to <deployId>` reverts an older deploy when nothing later touched its files. The last five deploys keep their backups (`coolftp init --keep-backups <n>`, 0 to turn it off). The Deploys tab has an Undo button.
- **Rollback.** `coolftp rollback` restores the previous commit that was live for the project, using a temporary git worktree so your working tree is untouched. `--to <commit|deployId>` targets any point in history. The Deploys tab in the app has the same buttons.
- **Verification.** Give a site a public `--url` (or a project one with `coolftp init --url`) and every deploy prints the URLs of changed files, fetches the homepage and up to four pages and reports the status codes, and compares up to four static files byte for byte with the local copy. A status failure exits with code 3; a byte mismatch is reported as stale (something between the server and the world, a cache or a CDN, is still serving the old version) without failing. Images the host recompresses on the way out are recognized and count as live. `coolftp verify` re-runs the checks any time; `history` shows live, failed or stale per deploy. MCP results carry the same verdict so an agent never calls an unverified deploy live.
- **Confirmed uploads.** In jobs of up to 50 files, every upload's size is read back from the server and a mismatch is retried. Changed files upload beside the live copy and are swapped in with a rename, and the manifest is written the same way, so a dropped connection never leaves a half-written file or manifest behind.
- **Host key pinning.** SFTP host keys are recorded on first use in `known_hosts.json` and a changed key is refused with a loud error. `coolftp site trust <name>` forgets the recorded key after a legitimate server rebuild; `coolftp site keys` lists them.
- **Encrypted passwords.** On Windows, passwords and key passphrases in `sites.json` are encrypted with DPAPI under your user account. The CLI and the app share the store.
- **Resumable deploys.** Transfers retry up to three times. If a deploy still fails partway, files that landed are written to the manifest so the next run does not repeat them.

Any agent with a shell can simply run `coolftp deploy` inside a linked project. The CLI detects Claude Code, Cursor, Codex, Gemini CLI and Aider from their environment and labels the call accordingly; pass `--agent <name>` to override.

The deploy skill Claude follows ships in the plugin, in [plugins/coolftp/skills/deploy](plugins/coolftp/skills/deploy/SKILL.md).

## How agent calls reach the app

When the desktop app is running it listens on a random `127.0.0.1` port and writes `hub.json` in that same folder with the port and a per-session token. The CLI and MCP server look for that file, and if the app answers, they send the command to the app instead of running it themselves. Events stream back as NDJSON, so the terminal still shows progress, and the app shows the same call in its **Agents** panel, its transfer queue, and its deploy history. If the app is closed, the CLI runs everything in-process. `--direct` forces that.

## How deploys decide what to upload

1. Scan the local folder, hashing files (SHA-256, cached by size and mtime).
2. Read `<remoteRoot>/.coolftp/manifest.json` from the server. It maps every deployed path to its hash.
3. Upload files whose hash differs or which are missing from the manifest, over up to four FTP connections for jobs of eight files or more (`coolftp site add --connections <n>` changes the count; SFTP multiplexes one). A changed file is uploaded beside the live one, the live one is moved into the backup folder, and the new one is renamed into place. Files in the manifest but not local are reported as stale and only removed with `--delete`, which also moves them into the backup.
4. Write the new manifest (to a temporary name, then swapped in), plus a deploy record (git commit, branch, dirty flag, message, agent, counts, duration, backup, connections), prune backups beyond the kept count, then run the live checks and store the verdict with the record.

On a server with no manifest yet, the remote tree is walked and compared by size; that first deploy establishes the manifest. `--force` re-uploads everything.

The manifest directory gets a `.htaccess` with `Require all denied`. On nginx, deny `/.coolftp` yourself or point `remoteRoot` above the web root.

## Updates

`coolftp status`, a deploy in a terminal, and the MCP server ask npm (the Claude Code plugin asks GitHub) whether a newer version is out, at most once a day. The request carries nothing about you or your sites, a failure is ignored, and `COOLFTP_NO_UPDATE_CHECK=1` turns it off.

## Free and Pro

The code is here to read, use and change under the [Elastic License 2.0](LICENSE). Two things it does not allow: removing or getting around the Pro limits, and selling coolFTP as a hosted service. Copies of 0.3.1 and earlier stay MIT.

coolFTP Free has every deploy feature for one site, reads its database, and sends snaps to one project. **coolFTP Pro** is a one-time $49 payment for unlimited sites, database changes with an undo, and snaps in every project (Windows), with updates for life and priority support, sold at [coolftp.com](https://coolftp.com/upgrade.html). A key bought for OwlSQL opens database changes here too, and one bought for magpieSnap opens snaps in every project.
