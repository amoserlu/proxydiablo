import { beforeEach, expect, it, vi } from 'vitest';

const client = { connect: vi.fn(), query: vi.fn(), end: vi.fn() };
const Client = vi.fn(function () { return client; });
vi.mock('pg', () => ({ default: { Client, DatabaseError: class extends Error {} } }));

const { countRows } = await import('../server/queryRunner');
const config = { id: -1, host: 'fixture.invalid', name: 'fixture', user: 'fixture', database: 'fixture' };

beforeEach(() => {
  vi.clearAllMocks();
  client.connect.mockResolvedValue(undefined);
  client.end.mockResolvedValue(undefined);
  client.query.mockImplementation(async (sql: string) => sql.startsWith('select')
    ? { command: 'SELECT', fields: [{ name: 'email' }], rows: [{ email: 'CANARY_SECRET_123' }, { email: 'b' }], rowCount: 2 }
    : { command: sql, fields: [], rows: [], rowCount: null });
});

it('returns only a number, inside a read-only transaction with a statement timeout', async () => {
  const count = await countRows(config, 'select email from users', 30000);
  expect(count).toBe(2);
  expect(typeof count).toBe('number');
  expect(client.query.mock.calls.map(call => call[0])).toEqual([
    'BEGIN READ ONLY',
    'SET LOCAL statement_timeout = 30000',
    'select email from users',
    'COMMIT',
  ]);
  expect(Client).toHaveBeenCalledWith(expect.objectContaining({ query_timeout: 35000 }));
});

it('rejects a timeout that is not a positive integer before connecting', async () => {
  await expect(countRows(config, 'select 1', Number.NaN)).rejects.toThrow('Invalid statement timeout.');
  expect(client.connect).not.toHaveBeenCalled();
});
