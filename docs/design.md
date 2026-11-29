# `gworkspace-mcp` — a fully capable Google Sheets and Docs MCP layer

> Written as `gsheets-mcp` (Sheets only); Docs support was added later (§15). Runtime names —
> `~/.config/gsheets-mcp/`, Keychain service `gsheets-mcp`, `GSHEETS_*` — keep the original name.
>
> This is a dated design record: early sections describe the plan as first written, and later
> amendments (§11 onward) record where it changed. For current behaviour, the README is the reference.

| | |
|---|---|
| **Status** | **built** — phases 1-4 implemented 2026-09-13; unit tests green, live suite written and gated |
| **Created** | 2026-09-13 |
| **Author** | Chakravarthy Ravichandran |
| **Scope** | Google Sheets only. Not Docs, not Slides, not Drive beyond id resolution. |

---

## 1. The problem

The connected first-party Google MCP servers cannot meaningfully work a spreadsheet. This is not a
guess — it is what their live tool schemas say.

| Tool | What it does | What it cannot do |
|---|---|---|
| `read_file_content` | whole-file natural-language dump of a spreadsheet | select a tab or a range; return **formulas** (values only); guarantee completeness — the schema itself says content "may be incomplete for very large files"; expose formatting, notes, data validation, filters, charts or pivots |
| `download_file_content` | whole-file export to CSV/text | same value-only limits; CSV export is single-sheet; no structure at all |
| `update_file` | **changes `title` and `parentId`. Nothing else.** | write a single cell |
| `create_file` | create a new file, optionally upload a whole body | edit an existing spreadsheet |

Net position today:

- **Reads are lossy.** You get rendered values from an unspecified subset of the file.
- **Writes do not exist.** There is no cell-write path of any kind. The only way to change a sheet
  is to create a replacement file, which loses every id, link, permission and revision.
- **Sheets API v4 is entirely absent.** No `values.get` / `batchGet` / `update` / `append` / `clear`,
  no `spreadsheets.get` with grid metadata, no `spreadsheets.batchUpdate`.

So for a working spreadsheet — say `1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd` — the current
capability is "read an approximation, change nothing".

### What "fully capable" has to mean

1. Read any range of any tab, as formatted values, raw values, **or formulas**.
2. Write, append and clear cells in place, preserving file identity and revision history.
3. Reach the whole structural surface: tabs, formatting, merges, freezes, data validation,
   conditional formatting, filters, named ranges, protected ranges, charts, pivots.
4. Be token-efficient enough to point at a real sheet without burning the context window.
5. Be safe enough to point at live business data — because every write is irreversible from the
   caller's side.

Points 4 and 5 are what separate this from a thin API wrapper, and most of the design below is
about them.

---

## 2. Shape

A **local stdio MCP server**, registered with `claude mcp add`. No hosted component, no network
listener, no third party in the data path.

- **Runtime:** Node 24 (already installed), TypeScript.
- **Deps:** `@modelcontextprotocol/sdk`, `googleapis`, `zod` for tool input schemas.
- **tsconfig baseline:** `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `skipLibCheck`,
  `esModuleInterop`, `isolatedModules`, `verbatimModuleSyntax`, `moduleDetection: force`,
  `target: es2022`.

```
gworkspace-mcp/
  src/
    index.ts        stdio bootstrap, tool registration, --read-only gating
    auth.ts         OAuth flow, multi-account token store
    client.ts       googleapis sheets client, retry/backoff, per-account cache
    a1.ts           A1 ↔ GridRange conversion  (the #1 source of bugs)
    render.ts       TSV/JSON encoders, truncation, blank trimming
    audit.ts        append-only write log
    tools/
      describe.ts  read.ts  write.ts  structure.ts  raw.ts  accounts.ts
  test/
  docs/design.md    ← this document
```

---

## 3. Tool surface

### The central problem

`spreadsheets.batchUpdate` accepts roughly forty distinct `Request` types. Exposing them one-to-one
would mean forty tools — a tool list that costs real context on every single turn, and a surface the
model has to pattern-match across rather than reason about. Exposing only a friendly subset is the
mistake every existing community server makes, and it is exactly why they stop being useful the
moment you need a pivot table.

The resolution is **three tiers plus one escape hatch**.

### Tier 1 — discovery

**`sheets_describe`** — url or id → structure, no cell data.

Returns per tab: `sheetId`, title, index, row/column counts, frozen rows/columns, hidden flag, and
critically the **used-range bounds** (`A1:G412`, not `A1:ZZ1000`). Plus spreadsheet-level named
ranges, protected ranges, and counts of charts, pivots and conditional-format rules.

This is the tool that must be called first, and the used-range bounds are the single most valuable
thing it returns: they are what stop a read from requesting `A:ZZ` and pulling back a wall of empty
cells. Every other tool takes a `sheetId` or an A1 range that this tool supplies.

### Tier 2 — values (the 90% path)

| Tool | Backed by | Notes |
|---|---|---|
| `sheets_read` | `values.batchGet` | Several A1 ranges in one call. `valueRender: FORMATTED \| UNFORMATTED \| FORMULA`. `FORMULA` closes a hard gap — formulas are invisible today. |
| `sheets_write` | `values.batchUpdate` | Array of `{range, values}`. `valueInput: RAW \| USER_ENTERED` — `USER_ENTERED` parses like typing, so `=SUM(A1:A9)` becomes a formula and `9/13` becomes a date. Default `USER_ENTERED`, but the distinction is documented in the tool description because it surprises people. |
| `sheets_append` | `values.append` | Appends below a table's last row. `insertDataOption: OVERWRITE \| INSERT_ROWS`. |
| `sheets_clear` | `values.batchClear` | Clears values, leaves formatting. |
| `sheets_find_replace` | `batchUpdate` `findReplace` | Scoped to a sheet or range, optional regex, match-case, entire-cell. Returns the match count. |

### Tier 3 — structure

Grouped by what the user is actually trying to do, not by API request type. Each is a thin wrapper
that builds `Request` objects and hands them to the same `batchUpdate` path as Tier 3's escape hatch.

| Tool | Covers |
|---|---|
| `sheets_manage_tabs` | add, delete, duplicate, rename, reorder, hide/show |
| `sheets_format` | number formats, font, text/background colour, borders, alignment, wrap, merge/unmerge, column width and row height, freeze panes |
| `sheets_data_tools` | data validation, conditional formatting rules, basic filters, filter views, sort, alternating-row banding |
| `sheets_named_ranges` | create/update/delete named ranges and protected ranges |

### The escape hatch

**`sheets_batch_update_raw`** — takes a literal Sheets v4 `requests[]` array and posts it.

This is the decision that makes "fully capable" true on day one rather than aspirationally. It covers
charts, pivot tables, developer metadata, slicers, data-source connections, and anything Google adds
after this is written — with no code change. The Tier 3 tools are ergonomic wrappers over the same
call, not a parallel implementation.

**The trade-off, stated plainly:** the escape hatch moves correctness onto the caller, which now has
to construct valid `GridRange` objects with correct `sheetId`s and half-open, zero-based indices —
a genuinely error-prone shape, and a wrong `sheetId` silently edits the wrong tab. Three things
mitigate it, and they are why the hatch is acceptable rather than reckless:

1. `sheets_describe` returns exact `sheetId` values, so they are never inferred.
2. `dryRun` (§5) returns the request that *would* be sent, for inspection before it is.
3. The wrappers exist precisely so the hatch is the exception, not the daily path.

### Supporting

- **`sheets_create`** — create a new spreadsheet with initial tabs. Drive's MCP can already create a
  blank one, but keeping it here means a create-then-populate workflow stays in a single server with
  a single auth identity.
- **`sheets_accounts`** — list authorised Google accounts (see §4).

### Coverage check against §1

| Gap | Closed by |
|---|---|
| No tab/range selection | `sheets_describe` + range args on every read |
| Values only, no formulas | `sheets_read` with `valueRender: FORMULA` |
| Silent truncation on large files | explicit caps + `truncated` flag + continuation range (§6) |
| No formatting/validation/filter metadata | `sheets_describe`, `sheets_format`, `sheets_data_tools` |
| **No cell write at all** | `sheets_write`, `sheets_append`, `sheets_clear`, `sheets_find_replace` |
| No structural mutation | Tier 3 + `sheets_batch_update_raw` |

---

## 4. Authentication

**OAuth 2.0 installed-app flow** — PKCE, loopback redirect on `127.0.0.1:<random port>`. One-time
`node dist/cli.js login` opens the browser; after consent the refresh token runs unattended indefinitely.
The server acts as the user, so it sees every sheet the user can see, with no re-sharing.

### Scopes — least privilege

**Default: `https://www.googleapis.com/auth/spreadsheets`, and nothing else.**

That is read and write on a spreadsheet *whose id you already have*. It grants no Drive search, which
means resolving "the sheet called Deal Tracker" to an id is deliberately **not** a default capability
— pass a URL or id, or use the already-connected Google Drive MCP to find it.

| Scope | Grants | Verdict |
|---|---|---|
| `spreadsheets` | read+write cells of a known spreadsheet | **required** |
| `drive.readonly` | read metadata **and contents** of every file in Drive | **rejected** — grants the entire Drive to get a filename lookup |
| `drive.metadata.readonly` | names, ids, mime types. Never file contents. | opt-in flag only, if title search is later wanted |
| `drive.file` | only files the app itself created or the user picked via Picker | **unusable** — excludes every pre-existing sheet, which is the whole use case |

### Multi-account

Required. Token store keyed by account email.

- `node dist/cli.js login --account a@example.com` — repeatable; one credential entry per account.
- `sheets_accounts` tool (and `node dist/cli.js accounts`) lists authorised accounts.
- Every tool takes an optional `account`. Default from `GSHEETS_DEFAULT_ACCOUNT`. When two or more
  accounts are authorised and no default is set, the tool **errors asking which** — it never picks
  one. Silently writing to the right sheet under the wrong identity is worse than an error.
- `google.auth.OAuth2` clients cached per account, so a call cannot leak across identities.

### Token storage

macOS Keychain via `security add-generic-password` (shelled out — avoids a native `keytar` build
step and one more thing that breaks on a Node upgrade). Service `gsheets-mcp`, account = the email.
Fallback `~/.config/gsheets-mcp/tokens/<email>.json` at mode `0600` when Keychain is unavailable.

The installed-app client secret is not a true secret under the OAuth spec, but it is gitignored
anyway — there is no reason to publish a client id someone can burn quota against.

---

## 5. Safety

Writes are irreversible from the caller's side and this points at live business data. The design
assumes a wrong write will happen eventually and makes it cheap.

- **`dryRun: true` on every mutating tool.** Returns the exact request(s) that would be sent plus an
  impact summary — ranges touched, cell count, tabs affected — and sends nothing. This is the primary
  defence against a malformed `GridRange` in `sheets_batch_update_raw`.
- **`--read-only` server flag** registers only Tier 1 and `sheets_read`. Recommended setup is to
  register the server **twice**: a read-only instance for daily use, and a read-write instance
  enabled deliberately when editing is the actual task.
- **`GSHEETS_ALLOWED_IDS`** — optional allowlist of spreadsheet ids that may be written. Everything
  else is read-only regardless of which instance is running.
- **Audit log** — append-only `~/.config/gsheets-mcp/audit.log`, one line per write:
  timestamp, account, tool, spreadsheetId, ranges, cell count. Google Sheets' own version history is
  the undo mechanism; the audit log is how you find *which revision* to undo to, which version
  history alone will not tell you.
- **No silent catch, anywhere.** `catch(() => {})` is banned. Wrap and rethrow with calling context,
  and surface the Google API's `error.message` verbatim — its messages about invalid ranges and
  permissions are specific and useful, and paraphrasing them destroys that.

### Rate limits

Sheets API quota is 300 requests/minute/project and 60/minute/user, per read and per write
separately. Handling:

- Exponential backoff with jitter on `429` and `503`, max 5 attempts, then fail loudly.
- Always prefer `batchGet` / `batchUpdate` so N logical operations cost one HTTP request. This is
  also why `sheets_read` and `sheets_write` take arrays rather than single ranges — it is a quota
  decision as much as an ergonomic one.

---

## 6. Token discipline

This decides whether the server is usable on a real sheet or merely correct. A 5,000-row tab read
naively as JSON will consume the context window and return nothing anyone wanted.

- **Every read is range-scoped and capped.** Defaults ~200 rows or ~50k characters, whichever binds
  first. On truncation the response carries `truncated: true` and the **next range to request**, so
  continuing is one obvious call rather than arithmetic.
- **TSV by default**, JSON on request. For a grid, TSV runs roughly 3× cheaper than an array of
  objects — no repeated keys, no braces, no quotes.
- **Trailing blank rows and columns trimmed** before encoding.
- **`sheets_describe` returns used-range bounds** so a read targets `A1:G412`, never `A:ZZ`.
- Tool descriptions state the discovery-first workflow explicitly, so the cheap call happens before
  the expensive one.

---

## 7. Testing

- **Unit, no network** — on the two things that actually break: A1 ↔ `GridRange` conversion (half-open
  zero-based indices, unbounded ranges, quoted sheet names containing apostrophes) and the Tier 3
  request builders. These are pure functions and should be tested as such.
- **Live smoke, gated** behind `GSHEETS_TEST_SPREADSHEET_ID` — creates a scratch spreadsheet,
  exercises every tool against it, deletes it. Never run against a real sheet.
- **No real sheet content, and no real spreadsheet ids, in the repo.** Fixtures are synthetic.

---

## 8. Alternatives considered and rejected

**Community `mcp-google-sheets` servers.** They exist and would be faster to adopt. Coverage
generally stops at values plus basic formatting, which fails requirement 3 — and adopting one means
granting a third-party server an unrestricted `spreadsheets` scope over business data, on a
dependency whose update cadence you do not control. For a tool that holds write access to live
financial and deal data, that is the wrong trade. Worth re-checking before build if one has since
grown full `batchUpdate` coverage.

**Apps Script web app as the backend.** Zero local auth and zero OAuth client setup, which is
genuinely attractive. Against: deploy friction on every change, a 6-minute execution ceiling that
interacts badly with large batch operations, and code that lives in Drive rather than git — so no
review, no history, no CI.

**Wait for first-party write support.** The connected Google MCPs may well add cell writes. There is
no published timeline, and the gap blocks work now. If it lands, this server's value drops to the
Tier 3 surface and the token discipline — still non-trivial, but worth revisiting rather than
defending.

---

## 9. Open questions

1. **Headless/CI — TBD.** The OAuth flow needs a browser exactly once; afterwards the refresh token
   runs unattended. The real question is whether this server will ever *start* somewhere with no
   browser and no Keychain — a CI runner, a cron box, a container. If it will, the options are
   pre-seeding a user refresh token as a CI secret (works, but that single secret reaches every sheet
   the user owns — a large blast radius) or adding a service-account path (robot identity, key JSON,
   each sheet explicitly shared with the robot email; smaller blast radius, but edits are attributed
   to the robot and sharing becomes a manual step per sheet). **Current assumption: local Mac only,
   so neither is built.** Revisit before any scheduled or automated use.
2. **Is in-server title→id search wanted at all,** given the Drive MCP already does it? If yes, it
   costs a `drive.metadata.readonly` scope. Default answer is no.

---

## 10. Build phases

| Phase | Contents | Why this order |
|---|---|---|
| **1** | Skeleton, `auth.ts`, multi-account token store, `sheets_describe`, `sheets_read` | Proves OAuth and Keychain storage — the only genuinely risky part — and already beats the status quo, since formula reads and range reads do not exist today. |
| **2** | `sheets_write`, `sheets_append`, `sheets_clear`, `sheets_find_replace`, `dryRun`, audit log | The capability that does not exist at all. `dryRun` and the audit log ship *with* the first write, not after it. |
| **3** | `sheets_batch_update_raw` first, then the Tier 3 wrappers over it | The hatch delivers full coverage immediately; the wrappers are then pure ergonomics on a proven path. |
| **4** | `--read-only` mode, `GSHEETS_ALLOWED_IDS`, retry/backoff, tests, `claude mcp add` instructions | Hardening, once the surface is settled. |

**Phase 1 done means:** `node dist/cli.js login` completes, `claude mcp list` shows the server connected,
and `sheets_describe` on `1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd` returns its tabs with
used-range bounds.

---

## 11. Build log — what was implemented, and where it departed from the above

Built 2026-09-13, all four phases. `npm test`: 28 unit tests pass, 17 live tests skipped pending
credentials. `npx tsc --noEmit` clean. The server registers 14 tools read-write, 4 under
`--read-only`, verified over a real stdio MCP handshake.

Five deliberate departures from the design as approved:

**1. `@googleapis/sheets` + `google-auth-library`, not the monolithic `googleapis`.**
Same API surface, an order of magnitude less to install, and no dependency on hundreds of unrelated
Google APIs. No downside found.

**2. Two identity scopes added: `openid email`.**
§4 requires that the server never guess which account it acts as. Without an identity scope the only
account label available is whatever the user typed at `login --account`, so signing in to the wrong
Google account in the browser would file personal credentials under the work label — precisely the
failure §4 sets out to prevent. The identity scopes carry no data access; they return the consenting
account's email, which login now verifies against `--account` and refuses on mismatch. The Drive
position is unchanged: no Drive scope by default, and `drive.readonly` never.

**3. A fourteenth tool, `sheets_inspect`.**
`sheets_describe` reports notes, validation and formatting only as per-tab counts, and `sheets_read`
returns values or formulas. Neither answers "what is the validation rule on B7, and does it carry a
note?" — a gap §1 lists but the original eleven tools did not actually close. `sheets_inspect`
returns per-cell formula, value, note, validation, effective format and hyperlink over a small range.

**4. A1 disambiguation rule, not anticipated in the design.**
`Sheet1` is ambiguous between a tab name and cell `SHEET1`, and so is every bare token. The rule
implemented: a token is a range only if its letter run is at most three characters (Sheets tops out
at column ZZZ) *and* it carries a digit or a colon. So `Summary` and `Sheet1` are tab names, `A1`
and `B:D` are ranges, and `ABC123` — genuinely ambiguous — resolves as a range, which quoting
overrides. Ranges mixing a bounded and an unbounded edge (`A1:B`) are rejected rather than guessed.

**5. The live smoke suite cannot delete its own scratch spreadsheet.**
Creating a spreadsheet is within the `spreadsheets` scope; deleting a file is not — that needs Drive
write access, which this server deliberately does not hold. The cleanup step attempts the delete and
**warns with the file id** when it fails, rather than failing the run. Accepting a stray scratch file
is the right trade against holding a Drive write scope permanently; the alternative, if the litter
becomes annoying, is a one-off manual cleanup rather than a broader grant.

### Open question 1 is now decided in the code, not just deferred

Headless/CI remains unbuilt, as assumed. The shape that makes it possible later is in place:
`auth.ts` resolves credentials through a single `getAuthClient`, so a service-account provider slots
in beside the OAuth one without touching any tool. Nothing else would need to change.

### What is not covered by tests

The unit tests cover A1 conversion and grid rendering — the pure logic, and where the bugs actually
were: two were caught and fixed during the build, a bare tab name parsed as a column range, and an
unquoted `!` accepted silently. Everything touching the network is covered only by the live suite,
which has not been run, because no Google account has been authorised yet. Until
`GSHEETS_LIVE_TEST=1` passes, treat every API-shaped claim in this document as designed and
typechecked but unproven.

---

## 12. Amendment — profiles (`config/*.env`)

Added 2026-09-13, after the initial build, at the founder's request: a config folder with one `.env`
per Google account.

### What changed

`config/<name>.env` files, loaded by `--profile <name>` or `GSHEETS_PROFILE`, with `default.env`
picked up automatically when neither is given. `src/config.ts` holds a ~40-line env parser rather
than a dependency. New CLI command `node dist/cli.js profiles`; `login --profile <name>` authorises the
account that profile names. `sheets_accounts` and the startup line both report the active profile.

The registration shape becomes one server instance per profile:

```bash
claude mcp add sheets-personal -- node .../dist/index.js --profile personal
claude mcp add sheets-work     -- node .../dist/index.js --profile work
```

Which is a real improvement on §4's multi-account design, not just sugar. §4 makes an ambiguous
account an error the caller must resolve per call; a profile resolves it per *instance*, so the
account is chosen by which tool you reach for. The §4 rule still stands underneath and still fires
when no profile, default or `account` argument settles it.

### The decision inside the request

**Profiles hold configuration, never credentials.** Refresh tokens stay in the Keychain keyed by
account email, so several profiles pointing at one account share a single stored token — authorise
once, use from any profile.

The alternative — tokens in the `.env` files — was rejected. It would put long-lived credentials
into the repo working tree, one `git add -f` or a careless `cp` away from being committed, in
exchange for nothing the Keychain does not already provide. `config/*.env` is gitignored with only
`example.env` tracked, but gitignore is a safety net rather than a reason to put a secret there.

An OAuth *client* id and secret may still go in a profile (`GSHEETS_CLIENT_ID`/`_SECRET`), since an
installed-app secret is not a true secret under the OAuth spec and a second account may live in a
different Cloud project. That is documented in `example.env` as the exception it is.

### Precedence, and why that order

An `account` tool argument, then a real environment variable, then the profile file, then the global
default in `accounts.json`. A profile never overwrites a variable already set: an MCP client's
`--env` or a shell export is a more specific instruction than a file on disk, and silently losing to
the file is the wrong surprise.

### Verification

12 new unit tests (59 total: 42 pass, 17 live-gated, 0 fail), covering the parser's awkward cases —
quoting, inline comments, `=` inside values, `export` prefixes — and the precedence rule. Both
profile shapes were confirmed over a real stdio handshake: `--profile personal` starts read-only
with 4 tools, `--profile personal-rw` read-write with 14, each reporting its account. `git add -n
config/` confirms only `README.md` and `example.env` are ever staged.

---

## 13. Amendment — OAuth app stays in Testing

Decided 2026-09-13 during setup.

`spreadsheets` is a **sensitive** scope, so switching an External app to production requires an app
name, support email, **homepage URL and privacy-policy URL**, on a domain Google accepts. Google
blocks the Publish button until all four exist.

Standing up two hosted pages, and a domain to carry them, to satisfy a consent screen no one but the
author will ever see is not worth it for a single-user local tool. **The app stays in Testing**, and
the documented consequence is accepted: Google expires the refresh token of an External app in
Testing after roughly seven days.

Nothing else is degraded — scopes, tools and behaviour are identical in Testing.

**Correction, 2026-09-20.** The seven-day expiry did not materialise. A refresh token issued on
2026-09-13 authenticated a live Sheets call seven days later with no re-consent. Google documents
the Testing-app expiry, so the code and the messaging stay as built — losing a token is still the
case worth handling well — but the documentation overstated it as a scheduled weekly event. It is
better described as possible and unpredictable. The `ReauthRequiredError` path has therefore never
fired in anger and remains covered only by unit tests.

### What was built instead

Retrying a dead refresh token only delays the same failure, so `withRetry` now detects it before the
backoff path and throws `ReauthRequiredError`, replacing Google's bare `invalid_grant` with the
account, the exact command including the active profile, and the reason:

```
Google credentials for you@gmail.com have expired or been revoked.
Re-authorise with:  node dist/cli.js login --profile personal
Expected roughly weekly: the OAuth app is in Testing, and Google expires refresh
tokens for a Testing app after about 7 days. Nothing is wrong with the server or
the spreadsheet.
```

Nine new unit tests (68 total: 51 pass, 17 live-gated, 0 fail) cover the detector against each shape
Google reports the failure in, confirm ordinary API errors are not mistaken for it, and check the
message names the profile when one is active and falls back to `--account` when not.

### Reversibility

Publishing later costs only the two URLs; no code changes. If this becomes tiresome the options, in
order of effort: point the URLs at a domain already owned, or move the account to Google Workspace,
where an Internal app has no testing/production split and no expiry at all.

---

## 14. Amendment — `drive.file`, and a self-inflicted error-message bug

Added 2026-09-13.

### The scope

§4 rejected `drive.file` as "unusable", and for its stated purpose that is right: it reaches only
files this OAuth client created, so it can never open a spreadsheet that already exists, which is
the entire use case. But §11 accepted, as a consequence, that the live suite would litter the user's
Drive with scratch spreadsheets it could not delete.

That was the wrong conclusion from a correct premise. The scratch spreadsheet *is* a file this
client created, so `drive.file` covers it precisely — and covers nothing else. It buys self-cleaning
tests at no cost to the blast radius, which `drive.readonly` never could.

`drive.file` is now requested at login, and `src/drive.ts` holds the one Drive call in the codebase.
Enabling the Drive **API** on the Cloud project is also required, and is a different thing from
granting a Drive **scope**: the API is a per-project switch, while reach is decided by scopes. The
combination — Drive API on, only `drive.file` granted — exposes nothing beyond this client's own
files. `docs/setup-gcp.md` now says so.

§4 stands otherwise: no `drive.readonly`, and `drive.file` remains no help for opening an existing
sheet.

### The bug this exposed, in code written earlier the same day

First run after adding the scope failed with:

> cannot delete …: not a file this client created, or already gone.

Untrue, and misleading in the expensive direction — it sends the reader to look at file ownership.
The real cause was in Google's response and had been discarded:

> Google Drive API has not been used in project 123456789012 before or it is disabled.

`deleteOwnFile` had collapsed 403 and 404 into a single guess and dropped the upstream message. That
is exactly what §5 forbids — "surface the Google API's `error.message` verbatim … paraphrasing them
destroys that" — written into the design, then violated by the first new function added after it.

Fixed: API-not-enabled is now distinguished from a genuine per-file permission failure, and every
branch quotes Google verbatim.

Worth recording because the failure mode generalises. The no-paraphrase rule is easiest to break in
a `catch` where one plausible cause is known and the others are not yet imagined; a handler that
asserts a cause instead of reporting one is a bug regardless of how sensible the guess looks.

---

## 15. Amendment — Google Docs, and the server becomes `gworkspace-mcp`

Added 2026-09-24 at the founder's request: Docs support inside this server rather than a second one.
Package and server identity renamed `gworkspace-mcp` v0.2.0; the git remote keeps its original name.

Surface: 24 tools read-write (14 Sheets, 10 Docs), 7 read-only. Scope added:
`https://www.googleapis.com/auth/documents`.

### The cost that was accepted

§3 argued against exposing forty tools because the list costs context on every turn of every
session. Adding Docs here takes the read-write list from 14 to 24, which is the same tax in a
smaller amount. It was chosen over a separate server for one login, one profile set and one set of
guards. The mitigation is the same as before: three tiers plus an escape hatch, so ten tools cover
Docs rather than the thirty-odd request types the API defines.

### The hard problem, which is not the same as Sheets

Sheets' difficulty is A1 ↔ GridRange conversion: fiddly, but static. Docs is worse in kind. A
document is one flat run of UTF-16 code units and everything is addressed by absolute offset, so
**an edit invalidates every index after it** — and `batchUpdate` applies requests in order, so the
second request in a batch acts on a document the caller never measured. A caller doing the obvious
thing (measure two spots, edit both) corrupts the second edit, and silently: the write succeeds, at
the wrong place.

`docindex.ts` holds three defences:

1. **Back-to-front ordering.** `orderForBatch` sorts index-bearing requests by descending anchor
   before sending, so each edit only disturbs text after itself. Stable, so equal anchors keep
   caller order — "insert A then B at the same spot" means what it says. Index-free requests sort to
   the front where nothing can disturb them. The reordering is reported in the response, because a
   caller who wrote requests in reading order deserves to know they were not sent that way.
2. **Measured, not guessed.** `docs_find` returns ranges computed against the document as it stands,
   mapping offsets back through text runs so a match spanning a formatting boundary — most matches —
   still yields correct indices.
3. **An index-free path.** `docs_replace_text` wraps `replaceAllText`, which carries no indices and
   cannot drift. The tool description names it as the safest way to change wording.

Two tools still cost an extra round trip by necessity, and say so: `docs_table` when populating,
because cell indices do not exist until the table does; and `docs_insert` with a text anchor, which
must read the document to resolve it.

### Verification

13/13 live Docs tests against the real API, including the one that matters — two insertions at
different anchors in one batch, which lands wrong if the ordering defence is absent. 17/17 live
Sheets. 63 unit tests, 13 of them new over the index logic: anchor extraction from each location
shape, descending order, stability, the hazard predicate, range validation, and cross-run matching.

### Correction to §11 and §14

Both said, and the live suite's own message said, that scratch files created *before* `drive.file`
was granted would need deleting by hand. That was invented reasoning, repeated three times without
being checked. `drive.file` is scoped to the **OAuth client**, not to the moment of consent: every
file this client ever created is reachable. All six accumulated scratch files were deleted in one
pass the moment the Drive API was switched on, including the oldest.

The lesson is the same one §14 drew about `catch` blocks, in a different costume: a plausible
mechanism was asserted as fact, and because it produced a believable symptom nobody questioned it.

---

## 16. Amendment — Docs tabs, and a bug that hid behind a plausible description

Added 2026-09-24, immediately after §15 shipped.

### The bug

Google Docs gained tabs in 2024: a document may hold several, each with an independent body and its
own index space, nested arbitrarily. The API makes the two views mutually exclusive, which is the
trap:

| `documents.get` | `body` | `tabs` |
|---|---|---|
| default | populated — **first tab only** | `undefined` |
| `includeTabsContent: true` | absent | populated, content under `tabs[].documentTab.body` |

§15 shipped without the flag. So on a multi-tab document every Docs tool read the first tab and
edited the first tab, reporting nothing — a search returned "not found" for text plainly present,
and an edit landed in the wrong tab. No error either way.

Invisible on single-tab documents, which is nearly all of them and all of the live suite, so the
13/13 pass in §15 said nothing about it.

### The same mistake as §14, one layer up

§15's own `open-tasks.md` entry described this as "tabs are reported but not addressable" — asserting
that `docs_describe` surfaced the tabs and only the *addressing* was missing. It did not. Without the
flag the field is `undefined`, so describe reported `tabs: []` on every document, always. The written
description of the bug was itself wrong, and plausible enough to go unchecked until a probe was run
against the live API.

That is §14's lesson a third time: a mechanism that sounds right, asserted without a check, and
believable enough that nobody looks. The countermeasure that actually worked here was cheap — one
throwaway script calling the API both ways and printing what came back.

### The fix

`includeTabsContent: true` always; `flattenTabs` walks `childTabs` depth-first so nested tabs are
addressable; `selectTab` resolves a tab by id or title. The read/write asymmetry is deliberate:

- **Reads** default to the first tab and disclose it — which tab was used, which others exist, and
  that their content is excluded. A read cannot damage anything, and erroring would make the common
  single-tab case tiresome.
- **Writes** refuse when there is more than one tab and none was named. This is the `auth.ts` rule
  about ambiguous accounts applied to tabs: silently editing the wrong one is worse than an error.

`injectTabId` stamps the tab onto every location-bearing field, applied centrally in `runDocsBatch`
rather than in each builder — so the grouped tools and the raw escape hatch behave identically, and a
request shape added later cannot quietly miss it. It also handles `replaceAllText`, which scopes by
`tabsCriteria` rather than a location, and leaves a caller's explicit `tabsCriteria` alone.

### What is still unverified

The Docs API has no request for creating a tab, so a genuinely multi-tab document cannot be built
from the test suite. 16/16 live Docs tests pass, but the multi-tab refusal and cross-tab addressing
are covered by unit tests alone. Recorded in `open-tasks.md` rather than left implied.
