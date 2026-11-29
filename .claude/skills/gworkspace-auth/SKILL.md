---
name: gworkspace-auth
description: "Authorise or re-authorise a Google account for the gworkspace-mcp server (Sheets + Docs). Use when a Sheets or Docs MCP tool fails with expired or revoked credentials, invalid_grant, or 'no stored credentials'; when the user says re-auth, re-login, token expired, or that an account stopped working; or when adding a new Google account, a new profile, or a second identity to the server. Also covers checking which accounts and profiles exist. Do NOT use for ordinary Sheets or Docs work with a working account, or for Google's own first-party connectors."
---

# gworkspace-mcp — accounts and authorisation

Two jobs: **re-authorise** an account whose token died, and **set up a new account**. Both are
short, but each has one step that silently does the wrong thing if skipped, flagged below.

Never guess at state. The server reports what exists — ask it first.

## Locate the server

Every command below runs from the server's directory — the repo root, whose `package.json` has
`"name": "gworkspace-mcp"`. If the current directory is not it, find it from the registrations:

```bash
SRV=$(claude mcp list 2>/dev/null | grep -o '[^ ]*/dist/index.js' | while read -r f; do
  d=$(dirname "$(dirname "$f")"); grep -q '"name": "gworkspace-mcp"' "$d/package.json" 2>/dev/null && echo "$d"
done | head -1)
cd "$SRV" && pwd
```

If that finds nothing, the server was never registered — ask the user for the repo path.

## Discover state

```bash
node dist/cli.js accounts    # authorised accounts; * marks the global default
node dist/cli.js profiles    # config/*.env profiles
claude mcp list | grep 'dist/index.js'   # registered instances and their profiles
```

A profile is a `config/<name>.env` file naming one account. One MCP instance is registered per
profile, so the account follows from which instance is used.

---

## Job 1 — re-authorise an expired account

The OAuth app is in Testing, so Google expires refresh tokens after 7 days (Google's policy; observed
lifetimes vary). Nothing is broken when this happens. Other causes — revocation, 6 months unused,
the 100-token limit, Workspace session controls, a new scope — are tabled in the README section
"When you will need to log in again"; the server shows the same message for all of them.

**Find out which accounts are actually dead** rather than re-authorising all of them. Each login
costs a browser round trip, so this is worth one command:

```bash
node --input-type=module -e '
const { getSheetsClient, withRetry } = await import("./dist/client.js");
const { listAccounts } = await import("./dist/auth.js");
for (const acct of (await listAccounts()).accounts) {
  try {
    const { sheets } = await getSheetsClient(acct);
    const r = await withRetry("probe", () => sheets.spreadsheets.create({
      requestBody: { properties: { title: "auth probe" } }, fields: "spreadsheetId" }));
    const { deleteOwnFile } = await import("./dist/drive.js");
    await deleteOwnFile(r.data.spreadsheetId, acct);
    console.log(`${acct}: OK`);
  } catch (e) {
    console.log(`${acct}: ${/expired or been revoked/.test(e.message) ? "EXPIRED" : e.message.split("\n")[0]}`);
  }
}'
```

The probe creates a throwaway spreadsheet and deletes it, because a read-only check cannot prove
write access still works. A **permission** error on a specific file is not expiry — the token
authenticated and Google refused that file.

Then, for each expired account, using the profile that names it:

```bash
node dist/cli.js login --profile <name>
```

**The step that matters:** the browser must be signed in as the account that profile names. Login
verifies the account that actually consented and **refuses to store a mismatch**, so a wrong choice
is caught rather than silently filing one account's credentials under another's name. If it refuses,
sign out of the other Google account or use a private window, and rerun.

Re-authorising changes nothing else — profiles, registrations and the Keychain keying all stay as
they were.

---

## Job 2 — set up a new Google account

### Before touching the server: add the account as a test user

The OAuth app is **External / Testing**, so only listed test users can consent. Skip this and consent
fails with *"Access blocked: app not completed verification"*.

Two things go wrong here, and both have cost real time:

1. **The project must be the one that owns the OAuth client** — not whichever project the console
   picker happens to show. Its number is the prefix of the client id:

   ```bash
   node -e 'const c=require(process.env.HOME+"/.config/gsheets-mcp/client.json");
   const k=Object.keys(c)[0];
   console.log("project:", c[k].project_id, "| number:", c[k].client_id.split("-")[0]);'
   ```

   Give the user a link with that number pinned in the URL:
   `https://console.cloud.google.com/auth/audience?project=<number>`

2. **The console must be signed in as the project owner**, which is generally *not* the account being
   added. The owner administers the project; the new account merely consents later in the OAuth
   popup. If the console is signed into the wrong account it shows a project list without this
   project, or acts in the wrong context silently.

Then: **Audience → Test users → Add users** → the new email → Save.

### Create the profile

```bash
cp config/example.env config/<name>.env
```

Edit it — the only required line is the account:

```
GSHEETS_DEFAULT_ACCOUNT=<email>
```

Optional, and worth asking the user about:

| Line | Effect |
|---|---|
| `GSHEETS_READ_ONLY=1` | Registers only the 7 discovery/read tools |
| `GSHEETS_ALLOWED_IDS=<id>,<id>` | Writes allowed only to these files; reads unrestricted |
| `GSHEETS_AUDIT_LOG=<path>` | Separate write log for this profile |

`config/*.env` is gitignored — only `example.env` is tracked. **Never commit a profile**, and never
put a token in one: refresh tokens live in the Keychain, keyed by account email, and are shared
across every profile naming that account.

### Authorise

```bash
node dist/cli.js login --profile <name>
```

Browser → pick **the new account** → *"Google hasn't verified this app"* → **Advanced → Go to …
(unsafe)** → grant. That warning is permanent for an unverified app and is not an error.

### Register an instance

```bash
claude mcp add -s user <instance-name> -- node "$PWD/dist/index.js" --profile <name>
```

`-s user` matters: without it the registration is **local** and the server only works inside this one
directory. Confirm with `claude mcp list`.

Name the instance after the identity, not the product — the name prefixes every tool, so
`mcp__<instance>__docs_describe`.

### Verify, then tell the user to restart

```bash
node dist/cli.js accounts
claude mcp list | grep 'dist/index.js'
```

MCP servers connect at session start, so **any session already running will not see the new instance
until it restarts** (or `/mcp`). Say so explicitly; otherwise the new account looks broken.

---

## Facts worth stating when asked

- **Accounts are isolated.** Each consent yields a token bound to that user. A shared OAuth client is
  an app identity, not an access grant — one account cannot read another's private files. Verified.
- **You do not name the account per call.** Pick the instance; the identity follows. An explicit
  `account` argument on any tool overrides it.
- **No Drive browse or search.** No `drive.readonly` scope, deliberately. Pass a URL or id, never a
  title. The user's own Google Drive MCP can resolve a title if needed.
- **Scopes:** `spreadsheets`, `documents`, `drive.file` (only files this client created), plus
  `openid`/`email` for identity. Adding a scope requires a re-login for every account.
- **Attribution follows the token.** Edits appear in version history as whichever account acted, even
  on a file another account owns.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `expired or been revoked` / `invalid_grant` | Testing-app token expiry | `login --profile <name>` |
| `Access blocked: app not completed verification` | Not a test user on the client's project | Add it; check the project number and console account |
| `you asked to authorise X but signed in as Y` | Wrong Google account in the browser | Private window, or sign out of the other; rerun |
| `no stored credentials for <account>` | Never authorised, or logged out | `login --account <email>` |
| `several accounts authorised … and no default set` | Ambiguous identity | Pass `account`, or `node dist/cli.js default <email>` |
| `Google returned no refresh token` | Re-consent without a fresh prompt | Revoke at myaccount.google.com/permissions, log in again |
| New instance invisible in another session | MCP connects at session start | Restart that session |
| An API reports disabled though it was enabled | Enabled on the wrong project, or wrong console account | Compare the project number against the client id prefix |

Full setup from scratch: `docs/setup-gcp.md`. Known gaps: `docs/open-tasks.md`.
