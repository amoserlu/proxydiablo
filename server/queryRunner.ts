import pg from 'pg';
import { databaseTls } from './dbTls.js';
import type { QueryResult } from '../src/shared/types.js';
import { runMysqlQuery } from './mysql.js';
import type { ResolvedConnection } from './pgadmin.js';

export interface QueryOptions {
  /** Server-side statement timeout for read-only queries. */
  timeoutMs?: number;
  /**
   * Reject chained statements on the server, not only in the classifier: MySQL disallows multiple
   * statements, and PostgreSQL runs the SQL with the extended protocol, which accepts exactly one.
   */
  singleStatement?: boolean;
}

/** Reviewed SQL. `params` carries bound variable values; without them MySQL keeps multi-statement scripts. */
export async function runQuery(
  conn: ResolvedConnection,
  sql: string,
  readOnly: boolean,
  params: unknown[] = [],
): Promise<QueryResult> {
  return runQueryWithParams(conn, sql, params, readOnly);
}

/**
 * Blind mode: runs one read-only query and returns only how many rows it produced. The rows stay inside
 * this function and are discarded, so callers cannot receive values, column names or timings.
 */
export async function countRows(conn: ResolvedConnection, sql: string, timeoutMs: number, params: unknown[] = []): Promise<number> {
  const result = await runQueryWithParams(conn, sql, params, true, { timeoutMs, singleStatement: true });
  return Array.isArray(result.rows) ? result.rows.length : 0;
}

export async function runReadOnlyQuery(
  conn: ResolvedConnection,
  sql: string,
  params: unknown[] = [],
): Promise<QueryResult> {
  return runQueryWithParams(conn, sql, params, true);
}

async function runQueryWithParams(
  conn: ResolvedConnection,
  sql: string,
  params: unknown[],
  readOnly: boolean,
  options: QueryOptions = {},
): Promise<QueryResult> {
  if (conn.engine === 'mysql') return runMysqlQuery(conn, sql, params, readOnly, options);
  const timeoutMs = validTimeout(options.timeoutMs);
  const client = new pg.Client({
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.user,
    password: conn.password,
    ssl: databaseTls(conn),
    connectionTimeoutMillis: conn.connect_timeout ? Number(conn.connect_timeout) * 1000 : 15000,
    // Client-side backstop in case the server ignores the statement timeout.
    query_timeout: timeoutMs ? timeoutMs + 5000 : undefined,
  });

  const started = Date.now();
  try {
    await client.connect();
    if (readOnly) {
      await client.query('BEGIN READ ONLY');
      try {
        if (timeoutMs) await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
        const result = await client.query(pgQueryConfig(sql, params, options.singleStatement));
        await client.query('COMMIT');
        return normalizePgResult(result, Date.now() - started);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    const result = await client.query(sql, params);
    return normalizePgResult(result, Date.now() - started);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * With `singleStatement`, the query uses the extended protocol even without parameters: the server then
 * refuses more than one statement (42601), whatever the classifier decided. pg supports `queryMode`, but
 * its type definitions do not declare it yet.
 */
export function pgQueryConfig(sql: string, params: unknown[], singleStatement = false): pg.QueryConfig {
  const config: pg.QueryConfig & { queryMode?: 'extended' } = { text: sql, values: params };
  if (singleStatement) config.queryMode = 'extended';
  return config;
}

export function normalizePgResult(result: pg.QueryResult | pg.QueryResult[], durationMs: number): QueryResult {
  const normalized = Array.isArray(result) ? pickDisplayResult(result) : result;
  return {
    columns: (normalized.fields ?? []).map((field) => ({ name: field.name, dataTypeID: field.dataTypeID })),
    rows: (normalized.rows ?? []) as Record<string, unknown>[],
    rowCount: normalized.rowCount ?? normalized.rows?.length ?? 0,
    command: normalized.command,
    durationMs,
  };
}

function pickDisplayResult(results: pg.QueryResult[]): pg.QueryResult {
  return (
    [...results].reverse().find((result) => result.fields?.length || result.rows?.length) ??
    results.at(-1) ?? {
      command: 'EMPTY',
      rowCount: 0,
      oid: 0,
      fields: [],
      rows: [],
    }
  );
}

/** Only positive integers reach SQL text, so the timeout can never inject a statement. */
export function validTimeout(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid statement timeout.');
  return timeoutMs;
}
