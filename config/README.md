# Profiles

One `.env` file per Google account, or per role for the same account.

Only `example.env` is tracked by git. Every other `*.env` here is ignored.

## What a profile is, and is not

A profile says **which account an instance acts as and what it may touch**. It holds no credentials.
Refresh tokens live in the macOS Keychain (elsewhere, a 0600 file under `~/.config/gsheets-mcp/tokens/`) keyed by account email, so every profile pointing at the
same account shares one stored token — authorise once, use from any profile.

That split is deliberate: profiles are configuration you might one day want to check in or share the
shape of, and the moment a secret lives beside them that stops being safe.

## Setting up

```bash
cp config/example.env config/personal.env       # edit GSHEETS_DEFAULT_ACCOUNT
node dist/cli.js login --profile personal       # browser consent, once per account
node dist/cli.js profiles                       # confirm
```

Repeat per account. A file named `default.env` is loaded automatically when no `--profile` is given.

## Registering with Claude Code

```bash
DIR=$(pwd)
claude mcp add -s user sheets-personal -- node "$DIR/dist/index.js" --profile personal
claude mcp add -s user sheets-work     -- node "$DIR/dist/index.js" --profile work
```

Each instance appears as its own set of tools, so which account a call runs as is decided by which
tool you reach for — not by a parameter that can be left off and guessed at.

Tools still accept an explicit `account`, which overrides the profile.

## Precedence

Highest wins:

1. An `account` argument on the tool call
2. A real environment variable (an MCP client's `--env`, or a shell export)
3. The profile file
4. `accounts.json` — the global default set by `cli.js default <email>`

A profile never overwrites a variable that is already set: an explicit instruction at launch is more
specific than a file on disk.

## A useful pair

Two profiles for one account — read-only for daily work, read-write scoped to the spreadsheets you
actually edit:

```bash
# config/personal.env
GSHEETS_DEFAULT_ACCOUNT=you@gmail.com
GSHEETS_READ_ONLY=1

# config/personal-rw.env
GSHEETS_DEFAULT_ACCOUNT=you@gmail.com
GSHEETS_ALLOWED_IDS=<the one or two ids you are editing>
GSHEETS_AUDIT_LOG=/Users/you/.config/gsheets-mcp/audit-personal.log
```

Full variable list: `config/example.env`.
