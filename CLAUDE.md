# gworkspace-mcp — agent guide

Google Sheets + Docs MCP server, stdio, acts as the user via OAuth. TypeScript, ESM, Node 22+.
Deps: `@modelcontextprotocol/sdk`, `@googleapis/sheets`, `@googleapis/docs`, `google-auth-library`, `zod`.

## Commands

| Task | Command |
|---|---|
| Install | `npm install` |
| Typecheck | `npm run typecheck` |
| Build (`src/` → `dist/`) | `npm run build` |
| Unit tests (no network; run against `dist/`, so build first) | `npm run build && npm test` |
| Live tests (real Google API, opt-in) | `GSHEETS_LIVE_TEST=1 node --test test/live.test.js` · `test/live-docs.test.js` |
| CLI (`login`, `logout`, `accounts`, `profiles`, `default`, `scopes`) | `node dist/cli.js --help` |

Tests import from `dist/`. Stale `dist/` = testing old code — always build before `npm test`.

## Layout

| Path | Responsibility |
|---|---|
| `src/index.ts` | Server entry; registers tools; read-only mode registers only the 7 read tools |
| `src/cli.ts` | CLI — everything interactive |
| `src/auth.ts` | OAuth installed-app flow, scopes, token store (macOS Keychain, else 0600 file) |
| `src/client.ts` | API clients, retry policy, write guards (`assertWritable`), re-auth errors |
| `src/config.ts` | Profiles: `config/<name>.env` loading and precedence |
| `src/a1.ts` | A1 ↔ GridRange conversion — most Sheets off-by-one bugs live here |
| `src/docindex.ts` | Docs index arithmetic, back-to-front request reordering |
| `src/render.ts` | Grid encoding + truncation for reads |
| `src/audit.ts` | Append-only write log |
| `src/drive.ts` | Only Drive access: delete files this client created (`drive.file`) |
| `src/tools/*` | Tool handlers: `describe`, `read`, `write`, `structure`, `raw`, `docs`, `accounts`, `common` |
| `test/*.test.js` | `node:test`; `live*.test.js` gated by `GSHEETS_LIVE_TEST=1` |
| `docs/design.md` | Design and rationale, section-numbered — cite `§n` |
| `docs/setup-gcp.md` | Google Cloud OAuth client walkthrough + failure table |
| `docs/open-tasks.md` | Known gaps; check before "fixing" something deliberate |

## Conventions

- Match surrounding code: module header comment says *why*; small pure helpers in `a1.ts` / `docindex.ts` with unit tests.
- Every mutating tool: `assertWritable` (read-only + allowlist), `dryRun`, audit log entry. New write tools must do all three.
- Surface Google API `error.message` verbatim; never collapse distinct errors into a guess (`design.md` §5).
- No silent `catch`. Rethrow or enrich.
- Zod schemas in each tool module; descriptions are what the model reads — keep them precise.
- `GSHEETS_*` env names and `~/.config/gsheets-mcp/` are legacy names kept for compatibility. Don't rename.

## Never

- Commit real spreadsheet/document ids, account emails, GCP project ids/numbers, or file content. Fixtures are synthetic; use `you@example.com`, `1AbCd…` style placeholders.
- Commit `config/*.env` (only `example.env`), `client.json`, `client_secret*.json`, or tokens.
- Add the `drive` or `drive.readonly` scope. Rationale: `design.md` §4.
- Run live tests or `login` without the user asking — they act on a real Google account.
- Add `.skip` / `.only`, or relax an assertion to get green.

## Skills

- `.claude/skills/gworkspace-auth/` — re-authorise an expired account, add a new account/profile.
