import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countRows } from '../server/queryRunner';
// Opt-in fixture only: a disposable PostgreSQL bound to loopback, no production credentials.
const port = Number(process.env.PROXYDIABLO_TEST_PGSQL_PORT);
const config = { host: '127.0.0.1', port, user: 'postgres', password: 'review-fixture-only', database: 'postgres' };
const conn = { ...config, id: -1, name: 'fixture', engine: 'postgresql' as const, sslmode: 'disable' };
const table = `blind_canary_${process.pid}`;
let admin: pg.Client;

async function canaryRows(): Promise<number> {
  const result = await admin.query(`select count(*)::int as n from ${table}`);
  return result.rows[0].n;
}

describe.skipIf(!port)('PostgreSQL blind queries', () => {
  beforeAll(async () => {
    admin = new pg.Client(config);
    await admin.connect();
    await admin.query(`create table ${table} (id int)`);
    await admin.query(`insert into ${table} values (1), (2), (3)`);
  });
  afterAll(async () => {
    if (!admin) return;
    await admin.query(`drop table if exists ${table}`);
    await admin.end();
  });

  it('counts the rows of one read', async () => {
    await expect(countRows(conn, `select id from ${table}`, 30000)).resolves.toBe(3);
  });

  it('refuses chained statements on the server, so a COMMIT cannot let a write through', async () => {
    const sql = `select 1 as x$a$; commit; delete from ${table}; select 1 as y$a$`;
    await expect(countRows(conn, sql, 30000)).rejects.toMatchObject({ code: '42601' });
    expect(await canaryRows()).toBe(3);
  });
});
