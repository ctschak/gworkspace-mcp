# Security

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting:
**Security → Report a vulnerability** on this repository. Include the version (`package.json`),
OS, and steps to reproduce. Expect an acknowledgement within 7 days.

In scope: credential handling, scope escalation, the write guards (`--read-only`,
`GSHEETS_ALLOWED_IDS`), and anything that lets a tool call reach a file or account it shouldn't.

## What the server stores, and where

Nothing is stored in this repository. All state lives in your home directory.

| Item | Location | Protection |
|---|---|---|
| OAuth client (`client_id` / `client_secret`) | `~/.config/gsheets-mcp/client.json`, or `GSHEETS_CLIENT_ID` / `GSHEETS_CLIENT_SECRET` | You create it; keep it `chmod 600`. A Desktop-app secret is not confidential under the OAuth spec, but treat it as private anyway |
| Refresh tokens | macOS Keychain, service `gsheets-mcp`, keyed by account email; elsewhere `~/.config/gsheets-mcp/tokens/<email>.json` | Keychain ACL, or file mode 0600 |
| Account index + default | `~/.config/gsheets-mcp/accounts.json` | Emails only, no tokens |
| Write audit log | `~/.config/gsheets-mcp/audit.log` (or `GSHEETS_AUDIT_LOG`) | File ids, ranges, counts — no cell content |
| Profiles | `config/*.env` in your clone | Configuration only, never credentials; gitignored except `example.env` |

## Access model

- **Your own OAuth client.** Each user creates their own Google Cloud project and client; no shared
  client or hosted backend exists, and nothing is sent anywhere except Google's APIs.
- **Narrow scopes:** `spreadsheets`, `documents`, `drive.file` (only files this client created),
  `openid`, `email`. Never `drive` or `drive.readonly`. See [`docs/design.md`](docs/design.md) §4.
- **Login** uses the installed-app loopback flow with PKCE, and refuses to store a token if the
  consenting account differs from the one requested.
- **Write guards:** `--read-only` removes write tools entirely; `GSHEETS_ALLOWED_IDS` refuses writes
  to any other file; every mutating tool supports `dryRun`.
- **An agent acts as you.** Anything a tool call can do, your Google account can do to files whose id
  it is given. Use a read-only profile by default and an allowlist for write profiles.

## Revoking access

Revoke the app at [myaccount.google.com/permissions](https://myaccount.google.com/permissions), then
`node dist/cli.js logout <email>` to delete the local token.
