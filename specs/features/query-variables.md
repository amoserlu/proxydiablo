# Query Variables

## Status
Implemented.

## Goal
Let an agent filter by personal data it must not see, such as a teacher's email, without the reviewer editing the SQL by hand. The agent writes `{{name}}` where the value goes. The reviewer types each value once per session. The SQL that is approved is exactly the SQL the agent sent.

## Syntax
- `{{name}}` with `name` matching `[a-z_][a-z0-9_]*`, 64 characters at most.
- Variables stand only for values. The following are rejected with a clear message, at submit time and in the tab:
  - a `{{…}}` inside a quoted string, quoted identifier, dollar-quoted string or comment;
  - a variable that touches identifier characters or a `.` (part of a name or a qualified identifier);
  - malformed variables such as `{{ x }}` or `{{X}}`;
  - more than one statement;
  - other `$n` (PostgreSQL) or `?` (MySQL) placeholders.
- MySQL is lexed under every backslash-escape mode. A variable must be found in the same place under all of them.

## Binding
- Variables are never concatenated into the SQL. PostgreSQL gets `$n`, one per name, reused for repeated names. MySQL gets `?`, one per occurrence, each bound to the same value.
- Classification, the read-only transaction and the write confirmations are worked out on the parameterised SQL.

## Values
- Values live only in server memory for the session. They are never written to disk, `environments.json` or logs.
- Only the UI sets values (`PUT /api/variables/:name`). Requesters can list names with `hasValue` (`GET /vars`) and clear one or all (`POST /vars/clear`). There is no CLI or requester route that sets or reads a value.
- An empty value is refused: clear the variable instead.

## What the requester receives
- Released, error, cancelled and revision responses never contain a value or the substituted SQL. Released and error responses add `variables: [names]`. Error responses carry the template SQL.
- Database error text that repeats a value, in any letter case, has it replaced with `{{name}}`.
- Result columns with a cell equal to a value are hidden in the tab and marked, case-insensitively and ignoring surrounding spaces. So are cells that contain a value of 6 or more characters. The reviewer can show such a column again with the eye toggle.
- Each run records `variableHashes` (`sha256:` plus the first 12 hex digits) on the tab, next to the template SQL.

## Blind mode
- Blind queries cannot use variables. Any `{{…}}` returns `blind_rejected` / `variables_not_allowed` and nothing runs, even when the value is set.

## UI
- A Variables bar under the header lists every variable used by an open request and every variable with a value. Values are masked unless **Show values** is on.
- Each variable can be set, edited or cleared. **Clear all** clears every value after a confirmation.
- SQL tabs highlight variables. With **Show values** on, the editor shows the values substituted, read-only.
- **Run** is disabled while a variable has no value or the variables are invalid. The tab names what is missing.
- The SQL formatter keeps `{{name}}` intact.

## Known limits
- The UI session cookie and the CLI token are the same per-process secret, as described in `blind-mode.md`. An agent able to read `bridge.json` could call UI endpoints and read the snapshot, which includes the values. This is the same exposure as unreleased result rows.

## Acceptance
- `select … where email = {{teacher_email}} or alt = {{teacher_email}}` runs as `$1 … $1` in PostgreSQL and `? … ?` with the value twice in MySQL. A value such as `x'); drop table users; --` is a parameter and changes nothing.
- No CLI or API response contains the value when the request is released, errors or is cancelled.
- A blind query with `{{x}}` returns `variables_not_allowed` and does not run.
- Run is refused with `variables_required: <names>` until every variable has a value.
- The tab keeps the template and a hash, not the value.
- `'{{x}}'` and `-- {{x}}` are rejected.
