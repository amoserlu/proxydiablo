import { describe, expect, it } from 'vitest';
import {
  bindSqlVariables,
  classifyTemplate,
  inspectSqlVariables,
  parseSqlVariables,
  SqlVariableError,
} from '../src/shared/sqlVariables';
import { findVariableColumns, maskVariableValues, variableHash } from '../server/variables';

const hostile = "x'); drop table users; --";

describe('binding {{variables}} as parameters', () => {
  it('reuses one PostgreSQL parameter for a repeated variable', () => {
    const sql = 'select id from teachers where lower(email) = lower({{teacher_email}}) or backup_email = {{teacher_email}} and school_id = {{school_id}};';
    expect(bindSqlVariables(sql, 'postgresql', { teacher_email: 'a@b.example', school_id: '44724' })).toEqual({
      text: 'select id from teachers where lower(email) = lower($1) or backup_email = $1 and school_id = $2;',
      params: ['a@b.example', '44724'],
      names: ['teacher_email', 'school_id'],
    });
  });

  it('binds each MySQL occurrence to the same value', () => {
    const sql = 'select id from teachers where email = {{teacher_email}} or backup_email = {{teacher_email}} and school_id = {{school_id}}';
    expect(bindSqlVariables(sql, 'mysql', { teacher_email: 'a@b.example', school_id: '44724' })).toEqual({
      text: 'select id from teachers where email = ? or backup_email = ? and school_id = ?',
      params: ['a@b.example', 'a@b.example', '44724'],
      names: ['teacher_email', 'school_id'],
    });
  });

  it.each(['postgresql', 'mysql'] as const)('keeps quotes and injection attempts in the parameter on %s', (engine) => {
    const bound = bindSqlVariables('select id from users where email = {{email}}', engine, { email: hostile });
    expect(bound.params).toEqual([hostile]);
    expect(bound.text).not.toContain('drop');
    expect(bound.text).not.toContain("'");
    expect(classifyTemplate('select id from users where email = {{email}}', engine)).toBe('read');
  });

  it('classifies the SQL as it runs, with placeholders', () => {
    expect(classifyTemplate('select 1 where {{a}} = {{a}}')).toBe('read');
    expect(classifyTemplate('delete from users where email = {{email}}')).toBe('write');
    expect(classifyTemplate("select '{{email}}'")).toBe('ambiguous');
  });

  it('leaves SQL without variables alone, including multi-statement scripts', () => {
    const sql = "SET statement_timeout = '5s'; select '{' as a, $tag${not a variable}$tag$;";
    expect(parseSqlVariables(sql)).toEqual({ names: [], occurrences: [] });
    expect(bindSqlVariables(sql).text).toBe(sql);
  });
});

describe('rejecting variables outside value positions', () => {
  const rejects = (sql: string, engine: 'postgresql' | 'mysql' = 'postgresql') =>
    expect(() => parseSqlVariables(sql, engine)).toThrow(SqlVariableError);

  it.each([
    ["select '{{email}}'", 'a quoted string'],
    ["select E'\\' {{email}}'", 'a quoted string'],
    ['select 1 -- {{email}}', 'a comment'],
    ['select 1 /* outer /* {{email}} */ */', 'a comment'],
    ['select $q${{email}}$q$', 'a dollar-quoted string'],
    ['select "{{email}}" from t', 'a quoted identifier'],
  ])('PostgreSQL: %s', (sql, where) => {
    expect(() => parseSqlVariables(sql)).toThrow(`cannot go inside ${where}`);
  });

  it.each([
    "select '{{email}}'",
    'select 1 # {{email}}',
    'select 1 -- {{email}}',
    'select `{{email}}` from t',
    "select 'a\\', {{email}} -- '", // a string or not, depending on NO_BACKSLASH_ESCAPES
  ])('MySQL: %s', (sql) => rejects(sql, 'mysql'));

  it.each([
    'select * from {{schema}}.users',
    'select {{col}}name from t',
    'select users.{{column}} from users',
    'select {{X}}',
    'select {{ email }}',
    'select {{1abc}}',
  ])('identifiers, fragments and bad names: %s', (sql) => rejects(sql));

  it('requires a single statement and no other placeholders', () => {
    expect(() => parseSqlVariables("set statement_timeout = '5s'; select {{a}}")).toThrow('single statement');
    expect(() => parseSqlVariables('select {{a}}, $1')).toThrow('$1-style');
    expect(() => parseSqlVariables('select {{a}}, ?', 'mysql')).toThrow('? placeholders');
    expect(parseSqlVariables('select {{a}};  -- trailing comment').names).toEqual(['a']);
    expect(parseSqlVariables("select data ? 'key' from t where id = {{id}}").names).toEqual(['id']);
  });

  it('reports the error without throwing for display', () => {
    expect(inspectSqlVariables("select '{{a}}'").error).toContain('quoted string');
    expect(inspectSqlVariables('select {{a}}, {{b}}, {{a}}')).toEqual({ names: ['a', 'b'] });
  });
});

describe('protecting values', () => {
  it('hashes a value without containing it', () => {
    const hash = variableHash('teacher@school.example');
    expect(hash).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(hash).not.toContain('teacher');
  });

  it('masks values repeated in database errors, in any case', () => {
    const error = 'duplicate key value violates unique constraint: Key (email)=(Teacher@School.example) already exists';
    expect(maskVariableValues(error, { teacher_email: 'teacher@school.example' }))
      .toBe('duplicate key value violates unique constraint: Key (email)=({{teacher_email}}) already exists');
    expect(maskVariableValues('a.b+c', { v: '.b+' })).toBe('a{{v}}c');
  });

  it('finds result columns that repeat a value', () => {
    const result = {
      columns: [{ name: 'id' }, { name: 'email' }, { name: 'note' }, { name: 'n' }],
      rows: [{ id: 7, email: ' Teacher@School.example ', note: 'sent to teacher@school.example', n: 44724 }],
      rowCount: 1,
      durationMs: 1,
    };
    expect(findVariableColumns(result, { teacher_email: 'teacher@school.example', school: '44724' })).toEqual(['email', 'note', 'n']);
    expect(findVariableColumns(result, { short: '7' })).toEqual(['id']);
  });
});
