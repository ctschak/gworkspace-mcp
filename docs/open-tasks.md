# Known limitations and open tasks

Known work not done. Nothing here blocks normal use.

Each item says what it costs and what it buys, so a reader can decide rather than just inherit a list.

---

## Multi-account: exercised, with one path still unproven

**Verified 2026-09-24** with two Google accounts authorised through the same OAuth client:

- Two Keychain entries coexist, keyed by account email.
- Each account acts as itself when named, and edits are attributed to it.
- **Cross-account isolation holds** — the second account was handed a document id owned by the first
  and was refused, exactly as a browser would refuse it. A shared OAuth client is an app identity,
  not an access grant; each consent yields a token bound to its own user.

Still unproven: the "refuse rather than guess" rule for an ambiguous account. It fires only when two
or more accounts are authorised and **no** default is set, which the auto-set default (below) makes
rare. `resolveAccount` reads its account index from a fixed path with no override, so there is no
seam to unit-test it through either. Adding a `GSHEETS_ACCOUNTS_FILE` override — mirroring
`GSHEETS_CONFIG_DIR` — would make it testable.

## The first account becomes the global default automatically

`accounts.json` records the first authorised account as `default`, because it was the only one.
Adding a second account does not revisit that, so a bare call with no profile and no `account`
argument acts as the first account.

Deterministic rather than a guess, and moot when every registered instance names its account
through a profile. But it is an artefact of ordering rather than a decision, and it is the
reason the ambiguity guard above never fires. Options, if it ever matters: clear the default so bare
calls must be explicit, or distinguish an auto-set default from a chosen one and invalidate the
former when a second account appears. **Accepted as-is for now.**

## Docs multi-tab support is unverified against a real multi-tab document

**Built 2026-09-24.** Every Docs tool takes an optional `tab` (id or title); reads default to the
first tab and disclose which one plus what they excluded; writes to a multi-tab document refuse
rather than guess. See `design.md` §16.

What remains: the Docs API has no request for creating a tab, so no genuinely multi-tab document can
be built from here. The live tests cover tabs being reported with real ids, an explicit tab honoured
for read and write, and an unknown tab refused — all on single-tab documents. **The refusal path and
cross-tab addressing are exercised only by unit tests.** Point the tools at a hand-made multi-tab
document to close this properly.

## The OAuth app stays in Testing, so tokens expire

Refresh tokens die periodically — observed surviving 7 days and dead by day 11, so the timing is not
predictable. `ReauthRequiredError` names the account and the exact command, and has fired correctly
in practice, so recovery is a ten-second re-login.

Publishing to production would end this, but requires a homepage URL and a privacy-policy URL on an
accepted domain, because `spreadsheets` is a sensitive scope. Reasoning in `design.md` §13. Revisit
only if the re-auth becomes frequent enough to annoy — no code changes either way.

## Headless/CI has no credential path

Still TBD from `design.md` §9. The OAuth flow needs a browser once; afterwards the refresh token runs
unattended, but only where a stored token exists (Keychain or 0600 file). Running in CI or a container would
need either a user refresh token as a CI secret (large blast radius — it reaches every file the user
owns) or a service-account path (robot identity, per-file sharing, edits attributed to the robot).

`getAuthClient` is the single seam, so a second credential provider slots in without touching any
tool. Nothing to do until something actually needs to run unattended.

## Title-to-id lookup is deliberately absent

Tools take a URL or id; there is no "open the sheet called X". Adding it costs the
`drive.metadata.readonly` scope (names and ids, never contents). The already-connected Google Drive
MCP can do the lookup, so this has not been worth a scope. `GSHEETS_ENABLE_TITLE_SEARCH=1` reserves
the switch but no tool implements it yet — either build it or drop the flag.

## Smaller things

- **No live test for `GSHEETS_ALLOWED_IDS` at the server boundary.** Both guards are unit-tested, and
  the live suites assert a read-only context refuses a write, but nothing drives a genuinely
  `--read-only` server process over stdio and asserts the write tools are absent. That is verified by
  hand only.
- **`docs_table` populate costs two round trips**, because cell indices do not exist until the table
  does. Documented in the tool description. Unavoidable without guessing at indices.
- **No delete/trash tool.** `drive.file` would permit deleting files this client created, and the
  test suites use it internally via `src/drive.ts`. Not exposed as a tool, deliberately — the blast
  radius of an agent-initiated delete outweighs the convenience. Reconsider only on a real need.
- **Audit log has no rotation.** One JSON line per write, growing forever. Trivial until it isn't.
- **`recordWrite` calls its field `spreadsheetId` for documents too.** Cosmetic, but it makes the
  audit log ambiguous about what kind of file was touched.
