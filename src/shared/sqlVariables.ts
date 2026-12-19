import { classifySql } from './sqlClassifier.js';
import type { DatabaseEngine, SqlClassification } from './types.js';

/**
 * `{{name}}` variables in reviewed SQL. The agent writes the template; the human gives each
 * variable a value once per session; execution binds values as parameters, never as text.
 */
export const VARIABLE_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;
export const VARIABLE_TOKEN_SOURCE = String.raw`\{\{[a-z_][a-z0-9_]*\}\}`;

export class SqlVariableError extends Error {}

export interface VariableOccurrence {
  name: string;
  start: number;
  end: number;
}

export interface ParsedVariables {
  /** Unique names in order of first appearance. */
  names: string[];
  occurrences: VariableOccurrence[];
}

export interface BoundSql {
  text: string;
  params: string[];
  names: string[];
}

export function isVariableName(name: string): boolean {
  return name.length <= 64 && VARIABLE_NAME_PATTERN.test(name);
}

/** Finds `{{name}}` variables outside strings and comments, or throws a SqlVariableError explaining why the SQL is invalid. */
export function parseSqlVariables(sql: string, engine: DatabaseEngine = 'postgresql'): ParsedVariables {
  if (engine !== 'mysql') return toParsed(lex(sql, { engine: 'postgresql', singleQuoteBackslash: false, doubleQuoteBackslash: false }));

  // MySQL string boundaries depend on sql_mode (backslash escapes): a variable must sit in the same
  // place under every mode, or the reviewer could approve SQL the server reads differently.
  let reference: VariableOccurrence[] | undefined;
  for (const singleQuoteBackslash of [true, false]) {
    for (const doubleQuoteBackslash of [true, false]) {
      const occurrences = lex(sql, { engine: 'mysql', singleQuoteBackslash, doubleQuoteBackslash });
      if (!reference) reference = occurrences;
      else if (JSON.stringify(reference) !== JSON.stringify(occurrences)) {
        throw new SqlVariableError('Where a {{variable}} starts or ends depends on the MySQL sql_mode (backslash escapes). Move it out of any quoted text.');
      }
    }
  }
  return toParsed(reference ?? []);
}

/** Names and the parse error, for display. Never throws. */
export function inspectSqlVariables(sql: string, engine: DatabaseEngine = 'postgresql'): { names: string[]; error?: string } {
  try {
    return { names: parseSqlVariables(sql, engine).names };
  } catch (error) {
    return { names: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Replaces variables with bind placeholders: `$n` in PostgreSQL (one per name, reused) and `?` in MySQL
 * (one per occurrence, each bound to the same value). Without values, params hold empty strings,
 * which is enough to classify the SQL.
 */
export function bindSqlVariables(sql: string, engine: DatabaseEngine = 'postgresql', values: Record<string, string> = {}): BoundSql {
  const { names, occurrences } = parseSqlVariables(sql, engine);
  let text = '';
  let cursor = 0;
  const params: string[] = engine === 'mysql' ? [] : names.map((name) => values[name] ?? '');
  for (const occurrence of occurrences) {
    text += sql.slice(cursor, occurrence.start);
    if (engine === 'mysql') {
      text += '?';
      params.push(values[occurrence.name] ?? '');
    } else {
      text += `$${names.indexOf(occurrence.name) + 1}`;
    }
    cursor = occurrence.end;
  }
  text += sql.slice(cursor);
  return { text, params, names };
}

/** Classification of the SQL as it will run: with bind placeholders in place of variables. Invalid templates are ambiguous. */
export function classifyTemplate(sql: string, engine: DatabaseEngine = 'postgresql'): SqlClassification {
  try {
    return classifySql(bindSqlVariables(sql, engine).text, engine);
  } catch {
    return 'ambiguous';
  }
}

interface LexOptions {
  engine: DatabaseEngine;
  singleQuoteBackslash: boolean;
  doubleQuoteBackslash: boolean;
}

const INSIDE_TOKEN = /\{\{[^{}]*\}\}/;
const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/;

function lex(sql: string, options: LexOptions): VariableOccurrence[] {
  const mysql = options.engine === 'mysql';
  const occurrences: VariableOccurrence[] = [];
  let bareParameter = false;
  let statementEnded = false;
  let multipleStatements = false;

  const rejectInside = (start: number, end: number, where: string) => {
    if (INSIDE_TOKEN.test(sql.slice(start, end))) {
      throw new SqlVariableError(`A {{variable}} cannot go inside ${where}. Write it as a bare value, for example lower(email) = lower({{teacher_email}}).`);
    }
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    const lineComment = mysql
      ? ch === '#' || (ch === '-' && next === '-' && (i + 2 >= sql.length || /[\s\x00-\x1f]/.test(sql[i + 2])))
      : ch === '-' && next === '-';
    if (lineComment) {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      rejectInside(i, stop, 'a comment');
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const stop = mysql ? blockCommentEnd(sql, i) : nestedBlockCommentEnd(sql, i);
      rejectInside(i, stop, 'a comment');
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || (mysql && ch === '`')) {
      const backslash = mysql
        ? ch === "'" ? options.singleQuoteBackslash : ch === '"' ? options.doubleQuoteBackslash : false
        : ch === "'" && isEscapeStringPrefix(sql, i);
      const stop = quotedEnd(sql, i, ch, backslash);
      rejectInside(i, stop, ch === "'" ? 'a quoted string' : 'a quoted identifier');
      i = stop;
      continue;
    }
    if (!mysql && ch === '$') {
      const tag = sql.slice(i).match(/^\$[a-zA-Z_][a-zA-Z0-9_]*\$|^\$\$/)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        const stop = close === -1 ? sql.length : close + tag.length;
        rejectInside(i, stop, 'a dollar-quoted string');
        i = stop;
        continue;
      }
      if (/\d/.test(next ?? '') && !IDENTIFIER_CHAR.test(sql[i - 1] ?? '')) bareParameter = true;
    }
    if (mysql && ch === '?') bareParameter = true;

    if (ch === '{' && next === '{') {
      const match = sql.slice(i).match(/^\{\{([a-z_][a-z0-9_]*)\}\}/);
      if (!match || !isVariableName(match[1])) {
        const shown = sql.slice(i, Math.min(sql.length, i + 40)).split('\n')[0];
        throw new SqlVariableError(`Invalid variable "${shown}". Use {{name}} with lowercase letters, digits and underscores, starting with a letter or underscore.`);
      }
      const end = i + match[0].length;
      if (IDENTIFIER_CHAR.test(sql[i - 1] ?? '') || IDENTIFIER_CHAR.test(sql[end] ?? '')
        || precedingCode(sql, i) === '.' || followingCode(sql, end) === '.') {
        throw new SqlVariableError(`{{${match[1]}}} must be a whole value: variables cannot be part of a name, identifier or SQL fragment.`);
      }
      if (statementEnded) multipleStatements = true;
      occurrences.push({ name: match[1], start: i, end });
      i = end;
      continue;
    }

    if (ch === ';') statementEnded = true;
    else if (statementEnded && !/\s/.test(ch)) multipleStatements = true;
    i += 1;
  }

  if (occurrences.length && multipleStatements) {
    throw new SqlVariableError('SQL with {{variables}} must be a single statement: bound parameters cannot be used across several statements.');
  }
  if (occurrences.length && bareParameter) {
    throw new SqlVariableError(mysql
      ? 'Do not mix ? placeholders with {{variables}}; use {{variables}} only.'
      : 'Do not mix $1-style placeholders with {{variables}}; use {{variables}} only.');
  }
  return occurrences;
}

function toParsed(occurrences: VariableOccurrence[]): ParsedVariables {
  return { names: [...new Set(occurrences.map((occurrence) => occurrence.name))], occurrences };
}

function blockCommentEnd(sql: string, start: number): number {
  const close = sql.indexOf('*/', start + 2);
  return close === -1 ? sql.length : close + 2;
}

/** PostgreSQL block comments nest. */
function nestedBlockCommentEnd(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth += 1;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else i += 1;
  }
  return sql.length;
}

function quotedEnd(sql: string, start: number, quote: string, backslash: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (sql[i] === quote && sql[i + 1] === quote) {
      i += 2;
      continue;
    }
    if (sql[i] === quote) return i + 1;
    i += 1;
  }
  return sql.length;
}

/** PostgreSQL E'...' strings take backslash escapes. */
function isEscapeStringPrefix(sql: string, quoteIndex: number): boolean {
  const prefix = sql[quoteIndex - 1];
  return (prefix === 'E' || prefix === 'e') && !IDENTIFIER_CHAR.test(sql[quoteIndex - 2] ?? '');
}

function precedingCode(sql: string, index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) if (!/\s/.test(sql[i])) return sql[i];
  return undefined;
}

function followingCode(sql: string, index: number): string | undefined {
  for (let i = index; i < sql.length; i += 1) if (!/\s/.test(sql[i])) return sql[i];
  return undefined;
}
