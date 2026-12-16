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
  client.query.mockImplementation(async (query: string | { text: string }) => queryText(query).startsWith('select')
    ? { command: 'SELECT', fields: [{ name: 'email' }], rows: [{ email: 'CANARY_SECRET_123' }, { email: 'b' }], rowCount: 2 }
    : { command: queryText(query), fields: [], rows: [], rowCount: null });
});

function queryText(query: string | { text: string }): string {
  return typeof query === 'string' ? query : query.text;
}

it('returns only a number, inside a read-only transaction with a statement timeout', async () => {
  const count = await countRows(config, 'select email from users', 30000);
  expect(count).toBe(2);
  expect(typeof count).toBe('number');
  expect(client.query.mock.calls.map(call => queryText(call[0]))).toEqual([
    'BEGIN READ ONLY',
    'SET LOCAL statement_timeout = 30000',
    'select email from users',
    'COMMIT',
  ]);
  expect(Client).toHaveBeenCalledWith(expect.objectContaining({ query_timeout: 35000 }));
});

it('sends the blind SQL with the extended protocol, so the server accepts only one statement', async () => {
  await countRows(config, 'select email from users', 30000);
  expect(client.query.mock.calls[2][0]).toEqual({ text: 'select email from users', values: [], queryMode: 'extended' });
});

it('rejects a timeout that is not a positive integer before connecting', async () => {
  await expect(countRows(config, 'select 1', Number.NaN)).rejects.toThrow('Invalid statement timeout.');
  expect(client.connect).not.toHaveBeenCalled();
});
