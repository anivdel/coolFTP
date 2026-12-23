# coolFTP for Claude Code

One plugin that lets Claude deploy your site to its SFTP, FTPS or FTP host: Hostinger, Bluehost, GoDaddy, any cPanel box, your own VPS. Only files that changed go up, the live site is checked afterwards, and a bad deploy is undone in one step, no git needed.

What it adds to Claude Code:

- **The coolFTP MCP server**, built in. The plugin carries its own copy of the coolftp CLI, so updating the plugin updates the server too: nothing to install from npm, and the desktop app is optional. Set `COOLFTP_BIN` to run a different coolftp instead.
- **A deploy skill** that tells Claude how to deploy safely: preview first, never call a deploy live until the site answered, never delete remote files unless you asked, stop when you deny something in the coolFTP app.
- **A setup form.** Say "add my server" and a page opens in your browser, served from your own computer. Pick your host, type the login your host gave you, and coolFTP tests it and finds the folder your website is in. The password never goes through the chat.
- **A second look before anything goes up.** Files that look private (keys, database dumps, backups) or that git ignores hold the deploy until you say yes, and you hear when someone edited a file on the server since the last deploy.
- **The owl: your site's database.** Ask "how many orders came in this week?" and Claude looks. The owl finds the database (MySQL or MariaDB: WordPress, Laravel, Joomla and the rest) by itself, in your site's own settings, and Claude never sees the password. Looking is free. Changing data is part of Pro: you switch it on, risky changes ask first, and every change that can be saved gets an undo.
- **The magpie: show Claude your screen.** This one needs the coolFTP desktop app, on Windows. Turn on Snaps there, then press Print Screen, box the problem and say what you want: Claude starts on it by itself, and a small card tells you when it is fixed. Free sends snaps to one project, Pro to every project. While snaps are on, Claude uses its four snap tools without asking each time; they only open the pictures you sent and fill in the card.
- **Commands:** `/coolftp:setup` links a project to your server, `/coolftp:deploy` deploys, `/coolftp:undo` puts the previous version back, `/coolftp:live` checks what is live, `/coolftp:database` looks into your database.
- **A live panel** beside the chat that shows each deploy as it runs: files flying to your site, the live check, a ✓ or ✗, told in plain English. `/coolftp-panel` opens it again after you close it.

Needs Node 18 or newer. The coolFTP desktop app (Windows) is optional: with it open, deploys show in the app, deletes, undos and rollbacks wait for your click, and you can send snaps of your screen.

## Install

In Claude Code:

```
/plugin install coolftp --marketplace anivdel/coolFTP
```

Answer `y` to add the marketplace, then pick a scope (user installs it for every project).

In the Claude desktop app: click + next to the prompt box, then Plugins, Add marketplace with `anivdel/coolFTP`, then add `coolftp`.

If you registered coolFTP by hand before (`claude mcp add coolftp ...`), remove that copy so Claude does not see every tool twice: `claude mcp remove coolftp -s user`. If you had the older `coolftp-live` mod, `/plugin uninstall coolftp-live`; its panel is part of this plugin now.

## First deploy

Say "set up coolFTP for this project" or run `/coolftp:setup`. Claude finds what folder gets served and links it. The first time, it opens a form in your browser for your server's login, so the password never passes through Claude. On a machine without a browser, `npx coolftp site add` asks the same questions in a terminal.

Then "deploy this". "Only deploy the contact page" sends just that. "Undo that" puts it back.

## Updates

Once a day the plugin asks GitHub whether a newer version is out, and Claude mentions it. The request carries nothing about you or your sites. `COOLFTP_NO_UPDATE_CHECK=1` turns it off.

## Develop

```
claude plugin validate plugins/coolftp
claude plugin test plugins/coolftp
claude --plugin-dir plugins/coolftp
```

`COOLFTP_BIN` points the MCP server at a specific `coolftp` executable, for example a source checkout's `packages/cli/dist/coolftp.js`.

## License

[Elastic License 2.0](LICENSE): read, use and change the code, but leave the Pro limits in. They are how coolFTP gets paid for.
