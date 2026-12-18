# 0114. An install's console address is kept in install.json

- **Status:** accepted
- **Date:** 2026-12-18

## Context

The links the bridge builds and `openadlc console-link` read the console's
address from `OPENADLC_CONSOLE_URL`. An install whose console was opened under
another name (a LAN name or a tunnel) could set that only by exporting it.
Nothing kept it. The login item carries a fixed list of names
(`LOGIN_ITEM_VARIABLES`), and `install.json` had no field for it. After a start
at login or a self-update, every link said `127.0.0.1` again. A person's shell
never reads the login item's environment, so `console-link` there could not
see it either.

The login item runs `openadlc up --at-login`, and a self-update restarts
through `self-update apply`. Both are the CLI's `main`. `main` reads
`install.json` and fills its own environment from `serviceEnv` for whatever the
shell has not exported. `up` then lays `serviceEnv` over the environment of
every service it starts.

## Decision

The console address is the optional `install.json` key `consoleUrl`. It is an
`http` or `https` URL, kept without a trailing `/`. `serviceEnv` hands it to
every service and to the CLI's own process as `OPENADLC_CONSOLE_URL`, and only
when it is set, so an empty value never overwrites an exported one. Unset,
`null` or blank means `http://127.0.0.1:<ports.console>`, as before. Any other
value stops every command with the key, the file and what to write.

Precedence is that of every `serviceEnv` key. A service started by `up` takes
the file's value over an exported one. The CLI's own commands keep a value
exported in their shell, so a one-off `console-link` for another address still
works.

The login item never carries it. `up` prints its console line from the same
value.

## What this rules out

- **The login item alone.** `console-link` runs in a person's shell, which
  never reads the item's environment. A self-update would carry only what the
  old bridge happened to have, with nothing written down.
- **Both the login item and the file.** That is two sources that can
  disagree, and the item's `up` reads the file anyway.
- **An `openadlc` command to set it.** It is set by editing the file, as
  `allowedHosts` and `publicUrl` are. A setter is its own change.

## What would make this worth revisiting

A way of starting an install that does not run the CLI's `main` over
`install.json`, such as a login item that starts the services directly. It
would have to carry the address itself. The same applies if the address had
to change while the install runs, without `openadlc down && openadlc up`.
