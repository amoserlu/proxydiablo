import pg from 'pg';
import { isVariableName } from '../src/shared/sqlVariables.js';
import { BLIND_REASONS, type BlindReason, type BlindResponse } from '../src/shared/types.js';

/** Server-side statement timeout for blind queries. */
export const BLIND_TIMEOUT_MS = 30_000;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const STATUSES = new Set(['blind_result', 'blind_rejected', 'blind_error']);
const REASONS = new Set<string>(BLIND_REASONS);
const MAX_VARIABLE_NAMES = 32;

/** MySQL ER_QUERY_TIMEOUT (max_execution_time) and MariaDB ER_STATEMENT_TIMEOUT (max_statement_time). */
const MYSQL_TIMEOUT_ERRNOS = new Set([3024, 1969]);

/**
 * Maps a database error to a blind response. Error messages, details and hints are never read into the
 * response: they can contain row values (for example `select (select email from users)::regclass` fails
 * with the email in the message). Only the SQLSTATE code survives.
 */
export function blindErrorResponse(error: unknown): BlindResponse {
  const fields = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;

  // mysql2 errors carry the SQLSTATE in `sqlState` and the MySQL error number in `errno`.
  if (typeof fields.sqlState === 'string') {
    if (MYSQL_TIMEOUT_ERRNOS.has(Number(fields.errno))) return { status: 'blind_error', reason: 'timeout' };
    return SQLSTATE.test(fields.sqlState) ? { status: 'blind_error', sqlState: fields.sqlState } : internalError();
  }
  if (fields.code === 'PROTOCOL_SEQUENCE_TIMEOUT') return { status: 'blind_error', reason: 'timeout' };

  // node-postgres server errors carry the SQLSTATE in `code`.
  if (error instanceof pg.DatabaseError) {
    if (error.code === '57014') return { status: 'blind_error', reason: 'timeout' };
    return typeof error.code === 'string' && SQLSTATE.test(error.code)
      ? { status: 'blind_error', sqlState: error.code }
      : internalError();
  }
  if (error instanceof Error && error.message === 'Query read timeout') return { status: 'blind_error', reason: 'timeout' };

  // Anything else failed before or around the query (DNS, TLS, network, IAM token): no SQLSTATE exists.
  return { status: 'blind_error', reason: 'connection_failed' };
}

/**
 * The only way a blind response leaves the server. It builds a new object field by field from a closed
 * set of shapes: a non-negative integer, a reason from a closed enum, or a five-character SQLSTATE.
 * Anything else, including extra fields, collapses to `internal_error`.
 */
export function serializeBlindResponse(value: unknown): BlindResponse {
  if (!value || typeof value !== 'object') return internalError();
  const input = value as Record<string, unknown>;
  const status = input.status;
  if (typeof status !== 'string' || !STATUSES.has(status)) return internalError();

  const allowedKeys = status === 'blind_result' ? ['status', 'rowCount']
    : status === 'blind_rejected' ? (input.reason === 'variables_required' ? ['status', 'reason', 'variables'] : ['status', 'reason'])
      : ['status', 'sqlState', 'reason'];
  if (Object.keys(input).some((key) => !allowedKeys.includes(key) || (input[key] === undefined && key !== 'status'))) {
    return internalError();
  }

  if (status === 'blind_result') {
    const rowCount = input.rowCount;
    if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) return internalError();
    return { status: 'blind_result', rowCount };
  }
  if (status === 'blind_rejected') {
    if (!isReason(input.reason)) return internalError();
    if (input.reason === 'variables_required') {
      // Names only: each must be a valid variable name, so no value can ride along.
      const names = input.variables;
      if (!Array.isArray(names) || !names.length || names.length > MAX_VARIABLE_NAMES) return internalError();
      if (!names.every((name) => typeof name === 'string' && isVariableName(name))) return internalError();
      return { status: 'blind_rejected', reason: 'variables_required', variables: names.map(String) };
    }
    return { status: 'blind_rejected', reason: input.reason };
  }

  const hasSqlState = 'sqlState' in input;
  const hasReason = 'reason' in input;
  if (hasSqlState === hasReason) return internalError();
  if (hasSqlState) {
    const sqlState = input.sqlState;
    if (typeof sqlState !== 'string' || !SQLSTATE.test(sqlState)) return internalError();
    return { status: 'blind_error', sqlState };
  }
  if (!isReason(input.reason)) return internalError();
  return { status: 'blind_error', reason: input.reason };
}

export function blindRejected(reason: BlindReason): BlindResponse {
  return { status: 'blind_rejected', reason };
}

function internalError(): BlindResponse {
  return { status: 'blind_error', reason: 'internal_error' };
}

function isReason(value: unknown): value is BlindReason {
  return typeof value === 'string' && REASONS.has(value);
}
