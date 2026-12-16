# Blind Mode

## Status
Implemented.

## Goal
Let an agent investigate data problems autonomously, for example with the `blind-db-debugging` method, without a human approving every query. While blind mode is enabled, read queries on every profile and database run unreviewed and the agent receives **only the number of rows**. Row values never leave Proxy Diablo. This is decided by code, not by the agent.

When a row count is not enough, the agent escalates to a normal supervised `submit`, which keeps human approval and release.

## Security assumption
**The agent is not malicious.** Blind mode prevents data from reaching the agent's transcript, and therefore the LLM provider, *by accident*. It does not stop an agent that deliberately infers values from row counts. For example, it could binary search with `WHERE email < 'm'` or encode a value in `generate_series(1, ascii(...))`. Only enable it for agents trusted not to do this.

Channels the code cannot close, accepted under this assumption:
- The row count itself, whether a query fails, and which SQLSTATE it fails with.
- Response time, which the agent can measure from outside.
- The CLI bridge token is the same token as the UI session cookie. An agent able to read `bridge.json` could call UI endpoints directly. The supervised flow has the same exposure.

## Commands
```bash
proxydiablo pgsql blind "<profile>" "<database>" --description "..." --sql "..."
```
`sql blind` is an alias. The command does not wait for a human. It prints one JSON line and exits with 0 on `blind_result` and 1 otherwise.

## Activation
- Blind mode is one global window: it covers every profile and database. There is no per-profile session.
- A human enables it from the UI with a duration of 15, 30 or 60 minutes.
- The agent can enable it too, when the user tells it to work in blind mode:
  ```bash
  proxydiablo blind on [--minutes 15|30|60]   # default 30
  proxydiablo blind status
  proxydiablo blind off
  ```
  Each prints one JSON line: `{"blind":"on","enabledBy":"cli"|"ui","expiresAt":"..."}` or `{"blind":"off","lastOff":"expired"|"ui"|"cli"}` (`lastOff` is omitted if it was never on).
  When a human switched it off (`lastOff: "ui"`), the agent must not re-enable it on its own.
  Letting the agent switch it on does not widen what leaves: the response allow-list is the same. It only removes the human click, so it relies on the same non-malicious-agent assumption.
- The UI header is highlighted while the window is active and says when the agent enabled it.
- Enabling again restarts the window with the new duration. A human can disable it at any time. It disables itself when the duration expires.
- If blind mode is disabled while a query runs, the count is withheld and the response is `blind_not_enabled`.

## Gate (in this order)
1. No active blind window → `blind_rejected` / `blind_not_enabled`.
2. More than one statement, including setup statements such as `SET` or `USE` → `blind_rejected` / `single_statement_required`. MySQL must agree under every lexing mode, and executable comments are never a single statement. The PostgreSQL lexer follows the server's quoting: nested block comments, `''` and `E''` strings (with backslash escapes), `""` identifiers, and dollar quotes, where a `$` right after an identifier character belongs to the identifier.
3. `classifySql` with the profile's engine is not `read` → `blind_rejected` / `read_only`.
4. Otherwise the query runs in a read-only transaction with a 30 s server-side statement timeout:
   - PostgreSQL uses `SET LOCAL statement_timeout`, and sends the SQL with the extended query protocol even without parameters. The server then refuses more than one statement (`42601`), so the single-statement rule does not depend on the classifier: `select 1 as x$a$; commit; delete from t; select 1 as y$a$` cannot commit the read-only transaction and write. A session-level `default_transaction_read_only` is not set: behind a transaction-mode pooler such as PgBouncer it would stay on a shared server connection and affect other clients.
   - MySQL uses `max_execution_time`, and MariaDB `max_statement_time`.
   - A client-side timeout acts as a backstop.
   - MySQL connections disallow chained statements.
5. Blind queries on the same profile run one at a time.

## Only a row count leaves
Responses are built from an allow-list. Nothing is filtered out by a deny-list.
- `countRows()` runs the query and returns a `number`. Rows never leave that function and are never stored in tabs, the log or the UI snapshot.
- `serializeBlindResponse()` is the only path out. It builds a new object field by field and accepts only these shapes:
  - `{ status: 'blind_result', rowCount }`, where `rowCount` is a non-negative safe integer.
  - `{ status: 'blind_rejected', reason }`, where `reason` comes from a closed enum.
  - `{ status: 'blind_error', sqlState }`, where `sqlState` matches `/^[0-9A-Z]{5}$/`.
  - `{ status: 'blind_error', reason }`.

  Anything else, including extra fields, becomes `{ status: 'blind_error', reason: 'internal_error' }`.
- **Error messages are never returned, including syntax-class (`42xxx`) errors.** They can contain row values: `select (select email from users limit 1)::regclass` or `query_to_xml('select ' || email, ...)` fail with the email inside the message. Only the SQLSTATE code is returned. To find out what failed, the agent uses `inspect` (structure metadata) or a supervised `submit`.
- Error codes: PostgreSQL `code`, mysql2 `sqlState`. Statement timeouts map to `reason: 'timeout'`. Errors without a SQLSTATE (network, TLS, IAM) map to `connection_failed`. A missing or rejected password maps to `password_required`; the human enters it through a supervised request and it stays in memory for the session.
- The `/pgsql/blind` route has its own error handling and never returns `error.message`.
- `durationMs` is not returned. Notices and warnings are not read. Nothing about the result is logged.
- The CLI applies the same allow-list again before printing.

## Reasons
`blind_not_enabled`, `single_statement_required`, `read_only`, `password_required`, `connection_failed`, `timeout`, `internal_error`.

## UI
- A header button opens the blind mode panel. While the window is active, the button is highlighted and marked `(agent)` if the agent enabled it.
- The panel enables blind mode for a duration and shows the active window with who enabled it, a countdown and a Disable button.
- It also shows an audit log of the latest 200 blind requests: time, profile, database, description, SQL, and the serialized response.

## Acceptance
- Without an active window, every blind request returns `blind_not_enabled` and no query runs.
- Once enabled, blind requests on any profile and database run.
- `proxydiablo blind on` enables it with `enabledBy: cli`; `blind off` disables it.
- On PostgreSQL, `select 1 as x$a$; commit; delete from t; select 1 as y$a$` is rejected as `single_statement_required`, and if sent straight to `countRows` the server refuses it with `42601` and `t` keeps its rows (`tests/pgsql-blind-integration.test.ts`, opt-in with `PROXYDIABLO_TEST_PGSQL_PORT`).
- `select id from users` returns `{"status":"blind_result","rowCount":N}` and nothing else.
- `select email::int from users` returns only `{"status":"blind_error","sqlState":"22P02"}`, and the email does not appear.
- `delete from users` returns `read_only`. `set statement_timeout = 0; select 1` returns `single_statement_required`.
- `select pg_sleep(40)` returns `timeout`.
- A canary value placed in rows, error messages, details and hints never appears in a CLI response or the UI snapshot.
