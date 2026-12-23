---
name: deploy
description: Deploy the current project to its web server (SFTP, FTPS or FTP shared hosting, cPanel, a VPS) with coolFTP, undo a deploy, or check what is live. Use when the user says "deploy", "ship it", "publish the site", "push to the server", "upload to my host", "put this live", "undo the deploy", "put it back", or asks whether the site is live.
---

# Deploy with coolFTP

coolFTP uploads only files whose content changed, records the git commit with each deploy, keeps the previous versions on the server so a deploy can be undone, and checks the live site afterwards. Use the `coolftp_*` MCP tools this plugin provides. Pass `cwd` as the project's absolute path on every call that takes it, so the right `.coolftp.json` is found.

If the `coolftp_*` tools are not available, the same commands exist as a CLI: `coolftp <command>` (or `npx -y coolftp <command>`), with `--json` for the full result.

## First time in a project

1. `coolftp_status`. If it reports a linked site, go to Deploying.
2. `coolftp_sites` lists the saved servers.
   - **None saved, or the user names a new one:** call `coolftp_add_site` with what you already know (`url`, `hosting`, a `name` such as the domain). It opens a form on the user's own computer; they type the login there, and coolFTP tests it and finds the web folder. Tell them in one or two sentences that the form is open, give them the link it returned, and say the password goes in the form, not here. If the result is "waiting for the user", end your turn; when they say they are done, call `coolftp_add_site` again with no arguments to get the saved site.
     - No browser on that machine (a remote shell): they run `npx coolftp site add` in their own terminal instead. It asks the same questions and hides the password.
     - "not started" means Free's one site is taken. Relay the options it lists; do not remove a site to make room.
   - **One or more saved:** ask which one this project goes to unless it is obvious.
3. `coolftp_init` with that `site`. Set `localDir` when the deployable output is a build folder such as `dist` or `build`, and `build` when it needs a build step (`npm run build`). A site added with `coolftp_add_site` already points at its web folder and knows its address. Set `remoteRoot` and `url` only when this project goes somewhere else on that server (a subfolder, another domain); if you are unsure where, `coolftp_ls` and look.

## Deploying

1. **Preview:** `coolftp_diff`. Summarise the plan in one line (new, changed, stale, size). Tell the user about each entry in `warnings`:
   - `private` or `gitignored` with `needsYes`: the deploy will not run until this is settled. Name the files and offer to ignore them for good (`coolftp_ignore` with the patterns in `ignoreWith`), which is nearly always right, or to deploy without them this once (`only`). `confirm: true` sends them, and needs the user's own yes after seeing the names; never set it on your own.
   - `server`: someone changed those files on the server since the last deploy. Say which. If the user may want those edits, `coolftp_read` or `coolftp_download` the server's version first.
   - `large`: say the size before you send it.
   If this is the first deploy to a server that already has a site on it, stop and ask.
2. **Deploy:** `coolftp_deploy` with a one-line `message` describing the change. To put only some files live, pass them in `only` (files, folders or patterns such as `*.css`); the rest stays pending, and undo and live checks work the same. Set `commit: true` only when the user asked to commit. Never set `delete` unless the user explicitly asked for files removed locally to be removed from the server too.
3. **Report the verdict, exactly:**
   - `live`: done. Give the counts and the URL.
   - live checks failed: the files landed but the site did not answer as expected. Say "uploaded, but not verified live", with the URL and the status it answered. Never call it live.
   - `stale`: the upload is complete but a cache or CDN in front of the server still serves the old copy for some files. Say so; do not deploy again to fix it.
   - `content: "repacked"` on an image: the host recompresses images on the way out. The new version is live; nothing to report.
   - an error before or during the upload: report the message. coolFTP keeps what landed, so running the deploy again continues it.

## Undo and rollback

- "Undo that", "put it back", or a deploy turns out wrong: `coolftp_undo`. It restores the previous versions of the files the last deploy changed or deleted and removes the files it added. It needs no git and works from a dirty tree. `dryRun: true` shows the work first; `to: <deployId>` from `coolftp_history` reverts an older deploy when nothing later touched its files. An undo can itself be undone.
- A specific earlier commit live again: `coolftp_rollback` (the previous live commit) or with `to: <commit or deploy id>`. It needs git. Set `build: true` only if the user confirms the build should run. For "undo the last deploy", prefer `coolftp_undo`.

## What is live

`coolftp_verify` fetches the site and the last deploy's files and reports status codes and whether static files match the local bytes. `coolftp_history` lists deploys with live / failed / stale and whether each can still be undone. `coolftp_stat` says whether a remote file exists and its size without downloading it.

## Approval

While the coolFTP desktop app is open, deletes, `delete` deploys, rollbacks and undos wait for the user to click Allow in the app. A result of "Denied in the coolFTP app" is the user's answer: stop and ask; never retry it or route around it.

## Single files

`coolftp_upload` sends one file; `coolftp_read`, `coolftp_write`, `coolftp_ls`, `coolftp_mkdir`, `coolftp_rename`, `coolftp_delete` work on the server. Relative remote paths resolve against the project's remote directory, the same place deploys go, so never add `public_html/` yourself; only paths starting with `/` are absolute. An upload that had to create a new top-level folder warns, which almost always means a doubled prefix. To put a project's own files live use `coolftp_deploy` with `only` instead: it can be undone and is checked live, and `coolftp_upload` is neither.

## Notes

- Files matching `.coolftpignore`, `.git`, `node_modules`, `.env*`, `*.log` are never uploaded. `coolftp_ignore` adds patterns to it. A pattern listed under `"allow"` in `.coolftp.json` never raises a warning; use it when the user says such files belong on the site.
- The build in `.coolftp.json` runs before each deploy; set `skipBuild` only if the user asks.
- An auth error means the saved login is wrong or was changed at the host. Do not guess: `coolftp_add_site` with that site's `name` opens the form with everything filled in except the password.
- When a result says a newer version is out, pass that on to the user once, at the end, with the steps it gives. Do not update anything yourself.
- "Could not open connection" warnings mean the host allows fewer parallel connections; the deploy carried on.
