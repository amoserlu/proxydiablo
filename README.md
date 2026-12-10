<p align="center">
  <img src="public/app-icon.png" alt="Proxy Diablo" width="112" height="112">
</p>

# Proxy Diablo

Proxy Diablo is a localhost-only, human-in-the-loop proxy for PostgreSQL, MySQL/MariaDB and shell commands. An AI agent can propose an exact action, but a person must review and approve execution in the browser before any result is released.

## Safety model

- The service binds only to `127.0.0.1` and uses per-process authentication.
- Every action includes a description and a `read` or `write` classification.
- Reads require one approval; writes and ambiguous SQL require two.
- Command output is captured silently and never written to service logs.
- SQL results support automatic sensitive-column filtering.
- Results are returned only after an explicit sensitive-data confirmation.
- SQL can name `{{variables}}`, such as a person's email, that the reviewer fills once per session in the UI. They run as bound parameters and their values are never sent to the requester.
- Optional **blind mode**: once a human enables it (from the UI, or by confirming the agent's `proxydiablo blind on`), reads on every profile run unreviewed and return only a row count (see below).
- Each request executes once. After execution, inputs are locked and only the reviewed output can be sent. Submit a new request to run again.
- Failed SQL requests offer **Send error + SQL** with an exact preview and sensitive-data confirmation. The CLI returns structured JSON and exits with code 1.
- **Cancel with explanation** lets the reviewer request a safer or narrower revision.

## Requirements

- Node.js 20.19 or newer (or Node.js 22.12+)
- Linux or WSL
- Optional: pgAdmin 4 on Windows for PostgreSQL profile integration

## Install

```bash
git clone https://github.com/amoserlu/proxydiablo.git
cd proxydiablo
npm ci
npm run build

mkdir -p ~/.local/bin
ln -sf "$PWD/bin/proxydiablo" ~/.local/bin/proxydiablo
ln -sf "$PWD/bin/proxydiablo-ui" ~/.local/bin/proxydiablo-ui
```

Ensure `~/.local/bin` is in `PATH`, then open the UI:

```bash
proxydiablo ui
```

The app is served at [http://localhost:17871](http://localhost:17871).

## Install the Codex skill

The included skill teaches Codex how to use Proxy Diablo without exposing credentials or unreleased output. Install the application first, then ask Codex:

```text
$skill-installer install the proxydiablo skill from https://github.com/amoserlu/proxydiablo/tree/main/.agents/skills/proxydiablo
```

Alternatively, after cloning the repository, install it manually for the current user:

```bash
mkdir -p ~/.agents/skills
ln -sfn "$PWD/.agents/skills/proxydiablo" ~/.agents/skills/proxydiablo
```

Codex detects the skill automatically. If it does not appear in `/skills`, restart Codex. Invoke it explicitly with `$proxydiablo` or let Codex select it when a task requires supervised PostgreSQL or local command execution.

## Manual environments

Besides pgAdmin profiles, Proxy Diablo reads PostgreSQL and MySQL environments from a JSON file. The default location is `~/.config/proxydiablo/environments.json`; set `PROXYDIABLO_ENVIRONMENTS` to use another path.

```json
{
  "environments": [
    {
      "name": "staging",
      "host": "db.staging.example.com",
      "port": 5432,
      "database": "app",
      "user": "readonly",
      "passwordEnv": "STAGING_DB_PASSWORD",
      "sslmode": "require"
    }
  ]
}
```

`name`, `host` and `user` are required; `engine` is `postgresql` (default) or `mysql`, `port` defaults to 5432 or 3306 by engine, and `database` is the default when a request omits one. Environments appear in `proxydiablo pgsql profiles` and the UI profile list, ahead of pgAdmin profiles, and pgAdmin is optional when at least one environment exists.

Password resolution order: a password typed in the UI for this session, the variable named by `passwordEnv`, the `password` field, then the standard `PGPASSWORD` / `~/.pgpass` lookup. If the server rejects the connection for lack of a password, the tab asks for one in the UI. It is kept in memory only and never written to disk. Prefer `passwordEnv` or the UI prompt over `password`.

### MySQL and MariaDB

Set `engine` to `mysql` for MySQL 8+ or MariaDB servers; everything else (password prompt, `passwordEnv`, `sslmode`, `rds-iam`) works the same. The `pgsql` CLI commands and the `sql` alias serve both engines; the environment decides which driver runs.

```json
{
  "name": "shop-staging",
  "engine": "mysql",
  "host": "mysql.staging.example.com",
  "database": "shop",
  "user": "readonly",
  "passwordEnv": "SHOP_DB_PASSWORD"
}
```

- Reads run with `SET SESSION TRANSACTION READ ONLY` and `START TRANSACTION READ ONLY`, so DML and DDL fail even if a script commits midway.
- SQL is classified with MySQL lexing (`#` and `-- ` comments, backticks, backslash escapes). Executable comments (`/*! */`, `/*M! */`), splits that depend on `NO_BACKSLASH_ESCAPES`/`ANSI_QUOTES`, `INTO OUTFILE`/`DUMPFILE`, and `SET GLOBAL` are never treated as reads.
- `inspect` treats the database as the schema: tables, views and columns default to the connected database; `--schema` selects another one and `--schemas` lists the databases the user can see.
- Dates are returned as stored (no timezone conversion) and `BIGINT`/`DECIMAL` values as strings, like PostgreSQL `int8`/`numeric`.
- `PGPASSWORD` and `~/.pgpass` do not apply; use `passwordEnv` or the UI prompt.

### AWS IAM database authentication

For RDS/Aurora databases (PostgreSQL or MySQL) that use IAM auth, set `auth` to `rds-iam` and name the AWS CLI profile. No password is stored anywhere: a fresh token is generated for every connection with `aws rds generate-db-auth-token` and TLS requires `verify-full`.

```json
{
  "name": "cec-prod",
  "host": "cec-prod.cryqwkvystyi.eu-west-2.rds.amazonaws.com",
  "database": "cec",
  "user": "my.name@example.com",
  "auth": "rds-iam",
  "awsProfile": "cec_developer"
}
```

`region` is derived from `iamHost` (when present) or `host`, and is required when it cannot be derived. For a tunnel, keep `host`/`port` as the local transport address and set `iamHost`/`iamPort` to the real RDS endpoint and database port. For example, use `host: "localhost", port: 15432, iamHost: "db.abc.eu-west-2.rds.amazonaws.com", iamPort: 5432`. When `iamHost` is set, `iamPort` defaults to the engine's port (5432 for PostgreSQL, 3306 for MySQL); otherwise it defaults to the connection port. The token must be signed for the real database endpoint, never the local tunnel address.

Role chains (`role_arn`, `source_profile`, `external_id`) and SSO sessions are handled by the AWS CLI through the profile. When the session has expired the error names the profile to log in with, for example `aws sso login --profile aircury_cec_developer`. Requires AWS CLI v2 (`PROXYDIABLO_AWS_CLI` overrides the executable).

## Usage

Run a supervised local command:

```bash
proxydiablo command \
  --classification read \
  --description "Generate a small local JSON response without changing state." \
  --command "node -e 'process.stdout.write(JSON.stringify({ok:true}))'" \
  --cwd "$PWD"
```

List and inspect pgAdmin profiles without exposing saved passwords:

```bash
proxydiablo pgsql profiles
proxydiablo pgsql inspect "<profile>" "<database>" --tables --schema public
```

Submit SQL for supervised execution:

```bash
proxydiablo pgsql submit "<profile>" "<database>" \
  --classification read \
  --description "Return the latest ten order statuses." \
  --sql "SELECT id, status FROM public.orders ORDER BY created_at DESC LIMIT 10;"
```

### Variables: values only the reviewer sees

When a query must filter by personal data the agent should not see, such as a teacher's email, the agent writes a `{{variable}}` where the value goes. Names use `[a-z_][a-z0-9_]*`.

```bash
proxydiablo pgsql submit "<profile>" "<database>" \
  --classification read \
  --description "Find the teacher whose email is {{teacher_email}} and list their schools." \
  --sql "SELECT t.id, t.school_id FROM teachers t WHERE lower(t.email) = lower({{teacher_email}});"
```

- The **Variables** bar under the header lists every variable the open requests use. Type each value once: later requests that name the same variable reuse it. You can edit or clear a variable, or clear them all. Values stay in server memory for this session only, never on disk or in logs.
- The SQL tab highlights variables. **Show values** shows them substituted, read-only; they are hidden by default. **Run** stays disabled, and the tab names the variable, until every variable has a value.
- Values are never concatenated into the SQL. Each `{{name}}` becomes a bind parameter: `$1` in PostgreSQL, reused for repeated names, or `?` in MySQL. Classification and the read-only transaction are worked out on that parameterised SQL. The SQL you approve is exactly what the agent sent.
- Variables can only stand for values: not table or column names, and not parts of an identifier. SQL with variables must be a single statement and must not mix in other `$1` or `?` placeholders. A `{{…}}` inside a quoted string, quoted identifier or comment is rejected when the request is submitted.
- Responses carry variable names (`"variables": ["teacher_email"]`) but never their values or the substituted SQL. Errors return the template SQL, and any database error text that repeats a value shows `{{name}}` instead. Result columns with a cell holding a variable's value are hidden in that tab and marked, so the value is not released unless you show the column again.
- The request and the blind audit log keep the template SQL plus a short hash of each value (`sha256:ab12…`), never the value.
- The agent can see which variables exist and clear them, but cannot set them:

```bash
proxydiablo vars list            # {"variables":[{"name":"teacher_email","hasValue":true}]}
proxydiablo vars clear [name]    # one variable, or all of them
```

### Blind mode

For autonomous investigations, blind mode can be enabled for 15, 30 or 60 minutes. It covers every profile and database. Only a human opens it: from the **Blind mode** button in the UI, or by confirming the agent's request when the user asks it to work in blind mode:

```bash
proxydiablo blind on [--minutes 15|30|60]   # default 30; waits for the human, then
                                            # {"blind":"on","enabledBy":"cli","expiresAt":"...","request":"confirmed"}
                                            # or {"blind":"off","request":"declined"} (exit 1)
proxydiablo blind status                    # {"blind":"off"} or the active window
proxydiablo blind off
```

`blind on` opens the blind mode panel with the requested duration and a **Confirm** / **Decline** choice. After a human disables blind mode in the UI, `blind on` is refused (`blind_off_by_human`) until a human enables it again there. The UI header highlights the active window and shows whether the agent asked for it; the human can disable it at any time. While it is active, the agent runs single read-only statements without approval. It receives only the row count:

```bash
proxydiablo pgsql blind "<profile>" "<database>" \
  --description "Hypothesis A: orders without a customer." \
  --sql "SELECT o.id FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE c.id IS NULL LIMIT 20;"
# {"status":"blind_result","rowCount":3}
```

Blind queries can use `{{variables}}` too, but only those that already have a value: they never wait for one. Otherwise they return `{"status":"blind_rejected","reason":"variables_required","variables":["teacher_email"]}` and the variable shows as pending in the UI. Fill it in and rerun the query.

Row values and error messages never leave Proxy Diablo. Failures return only a SQLSTATE code (`{"status":"blind_error","sqlState":"42703"}`) or a fixed reason such as `read_only`, `single_statement_required`, `timeout` or `blind_not_enabled`. Queries run in a read-only transaction with a 30 s timeout, and the database itself refuses more than one statement. Each one is listed in the UI audit log. To see actual values, use a supervised `submit`.

Blind mode assumes the agent is not malicious. It stops data from reaching the agent by accident, but a determined agent could still infer values from row counts. See [`specs/features/blind-mode.md`](specs/features/blind-mode.md).

The pgAdmin helper defaults to the standard Windows pgAdmin installation. Override it when necessary with `PROXYDIABLO_PGADMIN_PYTHON` and `PROXYDIABLO_PGADMIN_DB`.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Implementation details and safety contracts are documented in [`specs/`](specs/).

## Releases and changelog

See [GitHub releases](https://github.com/amoserlu/proxydiablo/releases) for tagged source versions and [CHANGELOG.md](CHANGELOG.md) for changes and migration notes.
Contributors should record user-facing changes under `Unreleased`; maintainers follow [the release procedure](docs/releases.md). Pushing a version tag runs validation and publishes the corresponding changelog entry.

## License

[MIT](LICENSE)

Profile discovery returns an origin-qualified `selector`: use `env:<name>` for a manual environment or `pgadmin:<id>` for a pgAdmin profile. The UI uses these selectors automatically. Bare names matching a manual environment are rejected so they cannot silently shadow a pgAdmin destination. Selectors for manual environments remain stable when the file is reordered; a removed environment never falls back to pgAdmin.

IAM connections require `sslmode: "verify-full"` (the default for IAM). Other IAM SSL modes are rejected before token generation. Set `sslrootcert` to the local path of the trusted RDS CA bundle if it is not in the runtime trust store. Through a tunnel, certificate identity is checked against `iamHost`, not localhost. Non-IAM connections also honor `verify-ca` and `verify-full`. TLS regression tests generate temporary certificates using `openssl`.
