---
description: Look into your site's database, or change it with an undo
---

Use the `coolftp_db_*` tools on the database behind this project's site (pass `cwd` as this project's absolute path).

If no database is connected yet, call `coolftp_db_connect`: it finds the login in the site's own settings. Never ask for a database password in the chat. Then do what the arguments below ask. With no arguments, list the tables in a line or two and offer one or two useful things to look at.

It starts look-only. When the user wants something changed, call `coolftp_db_connect` with `changes: true` and let them answer in the coolFTP app or on the page that opens. After a change, say in one line what changed and that you can undo it.

$ARGUMENTS
