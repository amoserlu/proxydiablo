---
name: proxydiablo
description: "Use when Codex must run PostgreSQL or MySQL through pgAdmin profiles or Proxy Diablo environments, or execute a local shell command through the Proxy Diablo web UI with human approval, silent output capture, sensitive-data release confirmation, and revision feedback."
---

# Proxy Diablo

Use Proxy Diablo for supervised PostgreSQL or MySQL data access and local command execution. Keep credentials and unreleased output outside the Codex tool transcript.

## Choose the proxy type first

Before composing a request, choose exactly one type:

- Use `pgsql` (or its alias `sql`) for profile discovery, structure inspection, and SQL execution. Each profile in `proxydiablo pgsql profiles` has an `engine` (`postgresql` or `mysql`); write SQL in that engine's dialect.
- Use `command` for local programs, HTTP/API calls, cloud CLIs, and other shell operations.

Do not route a shell command through the SQL proxy or bypass Proxy Diablo with direct database access.

## Classify and describe every executable request

Before submission:

1. Classify the exact SQL or command as `read` or `write`.
2. Use `read` only when it does not change database rows, files, remote resources, configuration, sessions, or other state.
3. Use `write` for any state change. If behavior is difficult to determine or conditional, use `write`.
4. Provide a concise description of what will run, what it reads or changes, and the intended output.

A read requires one human Run action. A declared write requires two. SQL is also parsed independently with the profile's dialect; detected writes and ambiguous SQL require two confirmations even if declared `read`. Detected reads run in a read-only transaction: if a statement only looks like a read but changes data (for example a function call), declare `write` and say so in the description, because the reviewer has to turn read-only off before running it.

## Commands

Open the local UI:

```bash
proxydiablo ui
```

Database metadata may be read directly because it contains structure, not row values. For MySQL the database is the schema: omit `--schema` to inspect the connected database, and `--schemas` lists databases.

```bash
proxydiablo pgsql profiles
proxydiablo pgsql inspect "<pgadmin profile>" "<database>" --schemas
proxydiablo pgsql inspect "<pgadmin profile>" "<database>" --tables --schema public
proxydiablo pgsql inspect "<pgadmin profile>" "<database>" --views --schema public
proxydiablo pgsql inspect "<pgadmin profile>" "<database>" --columns --schema public
proxydiablo pgsql inspect "<pgadmin profile>" "<database>" --all
```

Submit SQL and wait for human action:

```bash
proxydiablo pgsql submit "<pgadmin profile>" "<database>" \
  --classification read \
  --description "Read the latest ten orders and return their status." \
  --sql "select id, status from public.orders order by created_at desc limit 10;"
```

### Personal values: use `{{variables}}`

When a query must filter by a value you do not know or should not see, such as a person's email or name, write a `{{variable}}` in its place. Do not write a placeholder like `<TEACHER_EMAIL>` for the user to edit by hand. The user fills each variable once per session in the UI, and every later query that names it reuses the value. You never receive it.

```bash
proxydiablo pgsql submit "<profile>" "<database>" \
  --classification read \
  --description "Find the teacher whose email is {{teacher_email}}. PASS: one row." \
  --sql "select id, school_id from teachers where lower(email) = lower({{teacher_email}});"
```

- Names use lowercase letters, digits and underscores (`teacher_email`, `school_name`). Reuse the same name for the same value across queries.
- Use variables only where a value goes. Never put one inside quotes (`'{{x}}'`), inside a comment, or in place of a table or column name. Use a single statement, with no `SET` before it, and no other `$1` or `?` placeholders. The proxy rejects anything else.
- Say in `--description` what each variable should contain.
- Responses list variable names (`"variables": ["teacher_email"]`), never values. Do not try to recover a value. Do not select the column you filter on: cells that repeat a value are hidden from the output anyway.
- `proxydiablo vars list` shows which variables have a value. `proxydiablo vars clear [name]` clears one or all. You cannot set values.

### Blind mode (row counts only)

Blind mode is one switch for every profile and database. When the user tells you to use blind mode, ask for it with `blind on` and then test hypotheses with `blind` instead of `submit`. Do not ask for it unless the user asked for blind mode.

`blind on` waits until the user confirms or declines the request in the Proxy Diablo UI, which shows the duration. It prints `"request":"confirmed"` with the open window, or `"declined"`/`"cancelled"` and exits 1. If declined, do not ask again on your own: ask the user, or use `submit`.

```bash
proxydiablo blind on [--minutes 15|30|60]   # default 30; waits for the user
proxydiablo blind status
proxydiablo blind off                       # when you are done
```

Blind queries run without approval and return only the number of rows:

```bash
proxydiablo pgsql blind "<profile>" "<database>" \
  --description "Hypothesis A: orders without a customer." \
  --sql "select o.id from orders o left join customers c on c.id = o.customer_id where c.id is null limit 20;"
```

- Write `--description` as for `submit`: why you run the query, the hypothesis and what PASS/FAIL looks like. The user reads it in the blind mode audit log.
- `{{variables}}` work in blind queries only once the user has filled them. `variables_required` lists the names that still need a value: ask the user to fill them in the Variables bar, or submit a supervised query that uses them, then retry.
- Send exactly one read statement with no `SET`/`USE` before it. Use filtered `SELECT`s, not `COUNT(*)`, which always returns one row.
- Failures return only a SQLSTATE code (for example `42703`, undefined column). Check names with `inspect` instead of expecting a message.
- `blind_not_enabled`: run `proxydiablo blind status`. `lastOff: "expired"` → run `blind on` again (the user confirms it again) and continue. `lastOff: "ui"` → the user switched it off: `blind on` is refused with `blind_off_by_human` until the user switches it on in the UI; ask, or use `submit`. `password_required`: the password must first be entered through a supervised request.
- Use blind mode to narrow down a cause. Do not use it to reconstruct values. When you need actual values, escalate to a supervised `submit`.

Submit a local command and wait for human action:

```bash
proxydiablo command \
  --classification read \
  --description "Call the local Xero endpoint and return a narrowed JSON response." \
  --command "curl --silent --show-error http://localhost:3000/xero | jq '{status, items}'" \
  --cwd "/absolute/project/path"
```

If `proxydiablo` is not in `PATH`, use the repository launcher at `<proxydiablo-repository>/bin/proxydiablo` or install it as documented in the project README.

## Protect secrets and unreleased output

- Never place a secret value in SQL, a command string, a description, or CLI arguments. Reference an existing environment variable, credential store, profile, or authenticated session without expanding the secret in Codex's shell command.
- Never add tracing, verbose flags, debug output, `tee`, or redirections that could expose stdout/stderr before release.
- Command execution occurs in the blocking CLI process with its environment and selected working directory. stdout and stderr are captured silently and shown only in the localhost UI.
- Do not try to obtain command output through process inspection, temporary files, service logs, terminal capture, or a second invocation.
- Narrow command output proactively when practical, for example with `jq`, because command output has no automatic filtering.
- SQL row output is filtered by the local app. Treat filtered placeholders as final and never reconstruct them.
- Use only output returned by the blocking command after the human presses `Send output` and confirms that it contains no sensitive data.

If released output appears to contain a password, token, private key, session cookie, personal data, or another secret, immediately warn the user. Do not quote or repeat the sensitive value, do not continue analyzing it beyond what is needed to identify the risk, and recommend revocation or rotation when it may be an active credential.

## Handle the human response

The blocking command returns one of these outcomes:

- `released`: use only the released result. For SQL, mention any `filteredColumns`. For commands, interpret JSON when `outputKind` is `json`; otherwise use stdout/stderr and exit metadata.
- `revision_requested`: follow the explanation, reformulate only what is needed, reclassify the new request, and submit it again in the same conversation. Do not require the user to restate the task.
- `cancelled`: stop and do not resubmit.
- `error`: explain the failure without seeking hidden output or bypassing the proxy. Explicitly released SQL errors include the exact reviewed `sql` and `error` in JSON on stdout; the CLI exits with code 1. Use this report to propose a corrected new request.

Requests execute only once. After execution, inputs and outcomes are locked; do not try to reset or rerun the same tab. A corrected query or another execution requires a new supervised submission. Authentication failures may ask the user for a password before any SQL has executed.

Never interpret `revision_requested` as permission to broaden scope. If the feedback requires a new material choice, ask the user.

## Database boundaries

- Never ask for, print, store, infer, or expose database passwords.
- Inspect only profiles and structures needed for the request; do not explore unrelated databases or schemas.
- A read may begin with safe session settings before one `SELECT`, `WITH`, `SHOW`, `VALUES`, or non-analyze `EXPLAIN` statement.
- Submit write SQL only for a user-requested write operation.
