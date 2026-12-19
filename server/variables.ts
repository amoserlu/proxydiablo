import crypto from 'node:crypto';
import type { QueryResult } from '../src/shared/types.js';

/** Identifies a value without revealing it: `sha256:` and the first 12 hex digits. */
export function variableHash(value: string): string {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12)}`;
}

/** Replaces every occurrence of a variable's value (any letter case) with `{{name}}`, longest values first. */
export function maskVariableValues(text: string, values: Record<string, string>): string {
  const entries = Object.entries(values).filter(([, value]) => value.length > 0).sort(([, a], [, b]) => b.length - a.length);
  let masked = text;
  for (const [name, value] of entries) {
    masked = masked.replace(new RegExp(escapeRegExp(value), 'gi'), `{{${name}}}`);
  }
  return masked;
}

/**
 * Columns with a cell that holds a variable's value. A cell matches when it equals the value
 * (case-insensitive, ignoring surrounding spaces), or contains it when the value has 6 or more
 * characters; shorter values would match unrelated cells.
 */
export function findVariableColumns(result: QueryResult, values: Record<string, string>): string[] {
  const needles = Object.values(values).map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (!needles.length) return [];
  const columns = new Set<string>();
  for (const row of result.rows) {
    for (const column of result.columns) {
      if (columns.has(column.name)) continue;
      const cell = cellText(row[column.name]).trim().toLowerCase();
      if (!cell) continue;
      if (needles.some((needle) => cell === needle || (needle.length >= 6 && cell.includes(needle)))) columns.add(column.name);
    }
  }
  return [...columns];
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
