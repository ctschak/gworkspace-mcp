# Google Cloud setup

Everything needed to get an OAuth client for `gworkspace-mcp`, in the order that works, with the two
places it actually goes wrong.

Google renamed this area to **Google Auth Platform**; older consoles say **APIs & Services → OAuth
consent screen**. Both names are given below.

---

## 1. Project

[console.cloud.google.com/projectcreate](https://console.cloud.google.com/projectcreate)

Any name. No organisation needed. **Check the project selector in the top bar afterwards** — every
later step applies to the selected project, and configuring the wrong one is the usual way to lose
twenty minutes. Note the project id; you will want it for the API link in step 2.

## 2. Enable the APIs

Enable all three:

- [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com) — the Sheets tools
- [Google Docs API](https://console.cloud.google.com/apis/library/docs.googleapis.com) — the Docs tools
- [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) — only so the
  live test suites can delete the scratch files they create, via the `drive.file` scope

**Enable them on the project that owns the OAuth client.** That project's number is the prefix of
your client id (`123456789012-xxxx.apps.googleusercontent.com` → project `123456789012`), and the
API error names it explicitly if you get this wrong. A mismatch here is the single most common way
to lose an afternoon: the Enable click silently applies to whatever project the console picker is
showing, which may not be the one your client lives in — and if the browser is signed into a
different Google account, it may not be your project at all. Verify against the
[enabled-APIs list](https://console.cloud.google.com/apis/dashboard) with the project pinned in the
URL, not the picker.

Enabling the Drive **API** is not the same as granting a Drive **scope**: the API is a per-project
switch, while what the server can reach is decided by the scopes in step 3. With only `drive.file`
granted, enabling the API exposes nothing beyond files this client created itself.

Skipping any of them still lets `login` succeed — the failure arrives at the first tool call that
needs it, naming the API and the project.

## 3. Auth platform

[console.cloud.google.com/auth/overview](https://console.cloud.google.com/auth/overview)

- App name, user support email, developer contact email
- **Audience: External** — Internal requires a Workspace account; a personal Gmail cannot use it

Under **Data Access** (older: *Scopes*), add exactly:

```
https://www.googleapis.com/auth/spreadsheets
https://www.googleapis.com/auth/documents
https://www.googleapis.com/auth/drive.file
```

Plus `openid` and `email` if they are not already listed.

`drive.file` is per-file and reaches **only files this OAuth client created** — it cannot list, read
or touch anything else in the Drive. It is here so the live suite can clean up after itself.
**Never `drive.readonly`**, which would grant read of every file you own.

## 4. Test user — and leave the app in Testing

[console.cloud.google.com/auth/audience](https://console.cloud.google.com/auth/audience)

Add your own Google account under **Test users**. Without this, consent fails with *"Access blocked:
app not completed verification"*.

**Do not try to publish.** `spreadsheets` is a **sensitive** scope, so switching to production
demands a homepage URL and a privacy-policy URL on a domain Google accepts, and the Publish button
stays disabled until all four branding fields exist:

> Valid app name, support email, homepage url, and privacy policy url are required for switching the
> app to external production mode.

Standing up two hosted pages for a consent screen only you will ever see is a poor trade for a local
single-user tool. The accepted cost of staying in Testing is that **Google expires the refresh token
after 7 days** (Google's policy, subject to change — see the README's
[re-authorisation section](../README.md#re-authorisation-and-token-lifetime) for this and every other
re-auth scenario). Nothing else differs. The server turns that expiry into a clear instruction
rather than a raw `invalid_grant` — see the README.

## 5. OAuth client

[console.cloud.google.com/auth/clients](https://console.cloud.google.com/auth/clients) →
**Create client**

- **Application type: `Desktop app`** — the one field that matters
- Name: anything; it is a console label, never shown to users

There is **no redirect URI to fill in**. Desktop clients permit loopback redirects
(`http://127.0.0.1:<any port>`) automatically, which is what the login flow uses. If the form shows
an *Authorized redirect URIs* box you have selected *Web application* — go back and change it.

## 6. Install the client file

Download the JSON, then:

```bash
mkdir -p ~/.config/gsheets-mcp && chmod 700 ~/.config/gsheets-mcp
mv ~/Downloads/client_secret_*.json ~/.config/gsheets-mcp/client.json
chmod 600 ~/.config/gsheets-mcp/client.json
```

Verify it is a Desktop client — this must print `installed`:

```bash
node -e 'console.log(Object.keys(require(process.env.HOME+"/.config/gsheets-mcp/client.json"))[0])'
```

`web` means *Web application* was selected; delete the client and redo step 5.

## 7. Authorise

```bash
node dist/cli.js login --profile <name>
```

Browser opens → choose the account → *"Google hasn't verified this app"* → **Advanced → Go to …
(unsafe)** → grant. That warning is expected and permanent for an unverified app; it is not an error.

The refresh token goes to the macOS Keychain (service `gsheets-mcp`, account = the email); on other
platforms, to `~/.config/gsheets-mcp/tokens/<email>.json` at mode 0600.

---

## When it breaks

| Symptom | Cause | Fix |
|---|---|---|
| `Access blocked: app not completed verification` | Not on the test-user list | Add the account in step 4 |
| `accessNotConfigured` on the first tool call | Sheets API not enabled, or enabled on a different project | Step 2, on the right project |
| `Drive API has not been used in project …` when a live test cleans up | Drive API not enabled | Step 2; wait a minute after enabling |
| `Docs API has not been used in project …` | Docs API not enabled | Step 2 |
| An API you *did* enable still reports disabled | Enabled on a different project, or the console is signed into another Google account | Compare the project number in the error with your client id prefix; pin the project in the URL |
| `invalid_grant`, roughly weekly | Refresh token expired — app is in Testing, by design | Re-run `login`; the server prints the exact command. Other causes: [README](../README.md#when-you-will-need-to-log-in-again) |
| Publish button greyed out | Sensitive scope needs homepage + privacy-policy URLs | Expected. Stay in Testing |
| `redirect_uri_mismatch` | Client was created as *Web application* | Recreate as **Desktop app** |
| Google returned no refresh token | Re-consent without `prompt=consent` | Revoke at [myaccount.google.com/permissions](https://myaccount.google.com/permissions) and log in again |

## Scope notes

`spreadsheets` reads and writes a spreadsheet **whose id you already have**. It grants no Drive
search, which is deliberate — see `docs/design.md` §4 for why `drive.readonly` is rejected outright
and `drive.file` does not solve the problem it appears to.

`drive.file` covers every file **this OAuth client** created, whenever it created them — the grant is
scoped to the client, not to the moment of consent. So the live suites dispose of their own scratch
files, and files created before the scope was ever added are still reachable once it is.
