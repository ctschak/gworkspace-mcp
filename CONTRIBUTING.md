# Contributing

Issues and pull requests welcome.

## Setup

```bash
npm install
npm run build
npm test            # unit tests run against dist/ — build first
npm run typecheck
```

Unit tests need no Google account. To run the live suites you need your own OAuth client and an
authorised account (README Quickstart steps 1–4):

```bash
GSHEETS_LIVE_TEST=1 node --test test/live.test.js       # Sheets
GSHEETS_LIVE_TEST=1 node --test test/live-docs.test.js  # Docs
```

They create a scratch file, exercise every tool, and delete it. They never touch existing files.

## Pull requests

- One concern per PR. Typecheck, unit tests and build must pass (CI runs them, plus a secret scan).
- New behaviour gets a unit test. New Google API calls: say whether you ran the live suite.
- New write tools go through `assertWritable`, support `dryRun`, and write an audit entry.
- Keep scopes narrow — PRs adding `drive` or `drive.readonly` will not be accepted (`docs/design.md` §4).
- Design changes: update `docs/design.md`. Known gaps: `docs/open-tasks.md`.

## Never commit

- Real spreadsheet or document ids, account emails, Google Cloud project ids or numbers, file content.
  Use placeholders: `you@example.com`, `1AbCdEfGh…`.
- `config/*.env` other than `example.env`, `client.json`, `client_secret*.json`, tokens.

Using an AI agent? It should read [`CLAUDE.md`](CLAUDE.md) first.
