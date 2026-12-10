import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
vi.mock('../server/pgadmin', () => ({ listProfiles: vi.fn(), resolveConnection: vi.fn(async () => ({ name: 'fixture' })) }));
vi.mock('../server/queryRunner', () => ({ runQuery: vi.fn(), countRows: vi.fn() }));
vi.mock('../server/environments', () => ({ profileEngine: vi.fn(() => 'postgresql'), passwordPromptReason: vi.fn(), setSessionPassword: vi.fn() }));
import { BlindRequestNotFoundError, BlindSwitchedOffByHumanError, ProxyService } from '../server/service';
import { countRows } from '../server/queryRunner';
import { resolveConnection } from '../server/pgadmin';
import { passwordPromptReason, profileEngine } from '../server/environments';
import { BLIND_TIMEOUT_MS, blindErrorResponse, serializeBlindResponse } from '../server/blind';

const CANARY = 'CANARY_SECRET_123';
const request = { profile: 'env:fixture', database: 'app', sql: 'select id from users where id = 42', description: 'Hypothesis A' };

function pgError(code: string): pg.DatabaseError {
  const error = new pg.DatabaseError(`relation "${CANARY}" does not exist`, 0, 'error');
  Object.assign(error, { code, detail: CANARY, hint: CANARY, where: CANARY, position: '8' });
  return error;
}

function mysqlError(sqlState: string, errno = 1054): Error {
  return Object.assign(new Error(`Unknown column '${CANARY}'`), { sqlState, errno, code: 'ER_BAD_FIELD_ERROR', sqlMessage: CANARY, sql: CANARY });
}

function enabledService(): ProxyService {
  const service = new ProxyService();
  service.enableBlind(30, 'ui');
  return service;
}

function expectNoCanary(service: ProxyService, response: unknown): void {
  expect(JSON.stringify(response)).not.toContain(CANARY);
  expect(JSON.stringify(service.snapshot())).not.toContain(CANARY);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(resolveConnection).mockResolvedValue({ name: 'fixture' } as never);
  vi.mocked(profileEngine).mockReturnValue('postgresql');
});
afterEach(() => vi.useRealTimers());

describe('blind sessions', () => {
  it('rejects every query until blind mode is enabled', async () => {
    const service = new ProxyService();
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_rejected', reason: 'blind_not_enabled' });
    expect(service.blindStatus()).toBeNull();
    expect(countRows).not.toHaveBeenCalled();
  });

  it('covers every profile and database once enabled', async () => {
    vi.mocked(countRows).mockResolvedValue(2);
    const service = enabledService();
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_result', rowCount: 2 });
    await expect(service.runBlind({ ...request, profile: 'env:other', database: 'other_db' }))
      .resolves.toEqual({ status: 'blind_result', rowCount: 2 });
    expect(resolveConnection).toHaveBeenCalledWith('env:other', 'other_db');
  });

  it('opens a window the agent asked for only when a human confirms it, for the requested duration', async () => {
    const service = new ProxyService();
    const pending = service.requestBlind(15);
    expect(service.blindStatus()).toBeNull();
    expect(service.snapshot().blindRequest).toEqual({ id: pending.id, minutes: 15, requestedAt: expect.any(String) });
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_rejected', reason: 'blind_not_enabled' });

    const session = service.confirmBlindRequest(pending.id);
    await expect(pending.decision).resolves.toBe('confirmed');
    expect(session.enabledBy).toBe('cli');
    expect(Date.parse(session.expiresAt) - Date.parse(session.enabledAt)).toBe(15 * 60_000);
    expect(service.snapshot().blindRequest).toBeNull();
    expect(countRows).not.toHaveBeenCalled();
  });

  it('ends a request as declined, cancelled when the agent stops waiting, or cancelled when replaced', async () => {
    const service = new ProxyService();
    const declined = service.requestBlind(30);
    service.declineBlindRequest(declined.id);
    await expect(declined.decision).resolves.toBe('declined');
    expect(service.blindStatus()).toBeNull();
    expect(() => service.confirmBlindRequest(declined.id)).toThrow(BlindRequestNotFoundError);

    const abandoned = service.requestBlind(30);
    service.cancelBlindRequest(abandoned.id);
    await expect(abandoned.decision).resolves.toBe('cancelled');
    expect(service.snapshot().blindRequest).toBeNull();

    const first = service.requestBlind(15);
    const second = service.requestBlind(60);
    await expect(first.decision).resolves.toBe('cancelled');
    expect(() => service.confirmBlindRequest(first.id)).toThrow(BlindRequestNotFoundError);
    expect(service.snapshot().blindRequest?.id).toBe(second.id);

    service.cancelAllOpen();
    await expect(second.decision).resolves.toBe('cancelled');
    expect(service.blindStatus()).toBeNull();
  });

  it('refuses agent requests after a human switched blind mode off, until a human switches it on again', () => {
    const service = enabledService();
    service.disableBlind('ui');
    expect(() => service.requestBlind(30)).toThrow(BlindSwitchedOffByHumanError);
    expect(service.snapshot().blindRequest).toBeNull();

    service.enableBlind(15, 'ui');
    service.disableBlind('cli');
    expect(() => service.requestBlind(30)).not.toThrow();
  });

  it('only accepts supported durations in agent requests', () => {
    const service = new ProxyService();
    expect(() => service.requestBlind(5)).toThrow();
    expect(service.snapshot().blindRequest).toBeNull();
  });

  it('records who enabled it', () => {
    const service = new ProxyService();
    const session = service.enableBlind(15, 'cli');
    expect(session.enabledBy).toBe('cli');
    expect(Date.parse(session.expiresAt) - Date.parse(session.enabledAt)).toBe(15 * 60_000);
    expect(service.snapshot().blindSession).toEqual(session);
    service.enableBlind(60, 'ui');
    expect(service.blindStatus()?.enabledBy).toBe('ui');
  });

  it('expires after the chosen duration and can be disabled early', async () => {
    vi.useFakeTimers();
    vi.mocked(countRows).mockResolvedValue(1);
    const service = enabledService();
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_result', rowCount: 1 });
    vi.advanceTimersByTime(30 * 60_000);
    expect(service.snapshot().blindSession).toBeNull();
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_rejected', reason: 'blind_not_enabled' });

    expect(service.blindLastOff()).toBe('expired');
    service.enableBlind(15, 'cli');
    expect(service.blindLastOff()).toBeNull();
    service.disableBlind('ui');
    expect(service.blindLastOff()).toBe('ui');
    await expect(service.runBlind(request)).resolves.toEqual({ status: 'blind_rejected', reason: 'blind_not_enabled' });
    expect(countRows).toHaveBeenCalledTimes(1);
  });

  it('only accepts the supported durations', () => {
    const service = new ProxyService();
    expect(() => service.enableBlind(5, 'cli')).toThrow();
    expect(() => service.enableBlind(Number.NaN, 'ui')).toThrow();
    expect(service.snapshot().blindSession).toBeNull();
  });

  it('withholds the count when blind mode is disabled while the query runs', async () => {
    let finish!: (count: number) => void;
    vi.mocked(countRows).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const service = enabledService();
    const pending = service.runBlind(request);
    await vi.waitFor(() => expect(countRows).toHaveBeenCalled());
    service.disableBlind('ui');
    finish(7);
    await expect(pending).resolves.toEqual({ status: 'blind_rejected', reason: 'blind_not_enabled' });
  });
});

describe('blind SQL gate', () => {
  it.each([
    ['delete from users', 'read_only'],
    ['select * into copy from users', 'read_only'],
    ['explain analyze select 1', 'read_only'],
    ['do $$ begin perform 1; end $$', 'read_only'],
    ['set statement_timeout = 0; select 1', 'single_statement_required'],
    ['select 1; select 2', 'single_statement_required'],
  ])('rejects %s without running it', async (sql, reason) => {
    const service = enabledService();
    await expect(service.runBlind({ ...request, sql })).resolves.toEqual({ status: 'blind_rejected', reason });
    expect(countRows).not.toHaveBeenCalled();
  });

  it('classifies with the profile engine', async () => {
    vi.mocked(profileEngine).mockReturnValue('mysql');
    const service = enabledService();
    await expect(service.runBlind({ ...request, sql: 'select 1 /*! ; drop table users */' }))
      .resolves.toEqual({ status: 'blind_rejected', reason: 'single_statement_required' });
    await expect(service.runBlind({ ...request, sql: 'select * from users into outfile "/tmp/x"' }))
      .resolves.toEqual({ status: 'blind_rejected', reason: 'read_only' });
    expect(countRows).not.toHaveBeenCalled();
  });

  it('runs reads through countRows with the blind timeout and returns exactly status and rowCount', async () => {
    vi.mocked(countRows).mockResolvedValue(3);
    const service = enabledService();
    const response = await service.runBlind(request);
    expect(response).toStrictEqual({ status: 'blind_result', rowCount: 3 });
    expect(Object.keys(response)).toEqual(['status', 'rowCount']);
    expect(countRows).toHaveBeenCalledWith({ name: 'fixture' }, request.sql, BLIND_TIMEOUT_MS, []);
  });
});

describe('nothing from the database leaves except a row count or a SQLSTATE', () => {
  it.each([
    ['PostgreSQL error', () => pgError('42P01'), { status: 'blind_error', sqlState: '42P01' }],
    ['PostgreSQL data error', () => pgError('22P02'), { status: 'blind_error', sqlState: '22P02' }],
    ['PostgreSQL timeout', () => pgError('57014'), { status: 'blind_error', reason: 'timeout' }],
    ['MySQL error', () => mysqlError('42S22'), { status: 'blind_error', sqlState: '42S22' }],
    ['MySQL timeout', () => mysqlError('HY000', 3024), { status: 'blind_error', reason: 'timeout' }],
    ['MySQL malformed SQLSTATE', () => mysqlError(CANARY), { status: 'blind_error', reason: 'internal_error' }],
    ['network error', () => Object.assign(new Error(`connect ECONNREFUSED ${CANARY}`), { code: 'ECONNREFUSED' }), { status: 'blind_error', reason: 'connection_failed' }],
    ['thrown string', () => CANARY, { status: 'blind_error', reason: 'connection_failed' }],
  ])('%s', async (_name, makeError, expected) => {
    vi.mocked(countRows).mockRejectedValueOnce(makeError());
    const service = enabledService();
    const response = await service.runBlind(request);
    expect(response).toStrictEqual(expected);
    expectNoCanary(service, response);
  });

  it('a connection failure that needs a password', async () => {
    vi.mocked(resolveConnection).mockRejectedValueOnce(new Error(CANARY));
    vi.mocked(passwordPromptReason).mockReturnValueOnce('missing');
    const service = enabledService();
    const response = await service.runBlind(request);
    expect(response).toStrictEqual({ status: 'blind_error', reason: 'password_required' });
    expectNoCanary(service, response);
  });

  it('an unexpected count that is not a non-negative integer', async () => {
    const service = enabledService();
    for (const bad of [-1, 1.5, Number.NaN, CANARY, { rows: [CANARY] }, [CANARY]]) {
      vi.mocked(countRows).mockResolvedValueOnce(bad as never);
      const response = await service.runBlind(request);
      expect(response).toStrictEqual({ status: 'blind_error', reason: 'internal_error' });
      expectNoCanary(service, response);
    }
  });

  it('a failure in the service itself', async () => {
    vi.mocked(profileEngine).mockImplementationOnce(() => { throw new Error(CANARY); });
    const service = enabledService();
    const response = await service.runBlind(request);
    expect(response).toStrictEqual({ status: 'blind_error', reason: 'internal_error' });
    expectNoCanary(service, response);
  });

  it('logs requests and serialized responses only', async () => {
    vi.mocked(countRows).mockResolvedValueOnce(2);
    const service = enabledService();
    await service.runBlind(request);
    expect(service.snapshot().blindLog).toEqual([expect.objectContaining({
      profile: request.profile,
      database: request.database,
      sql: request.sql,
      description: request.description,
      response: { status: 'blind_result', rowCount: 2 },
    })]);
  });

  it('runs one query at a time per profile', async () => {
    const finishers: ((count: number) => void)[] = [];
    vi.mocked(countRows).mockImplementation(() => new Promise(resolve => { finishers.push(resolve); }));
    const service = enabledService();
    const first = service.runBlind(request);
    const second = service.runBlind(request);
    await vi.waitFor(() => expect(countRows).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(countRows).toHaveBeenCalledTimes(1);
    finishers[0](1);
    await expect(first).resolves.toEqual({ status: 'blind_result', rowCount: 1 });
    await vi.waitFor(() => expect(countRows).toHaveBeenCalledTimes(2));
    finishers[1](2);
    await expect(second).resolves.toEqual({ status: 'blind_result', rowCount: 2 });
  });
});

describe('serializeBlindResponse', () => {
  it.each([
    [{ status: 'blind_result', rowCount: 0 }],
    [{ status: 'blind_rejected', reason: 'read_only' }],
    [{ status: 'blind_error', sqlState: '42703' }],
    [{ status: 'blind_error', reason: 'timeout' }],
  ])('keeps %j', (value) => expect(serializeBlindResponse(value)).toStrictEqual(value));

  it.each([
    [undefined],
    [null],
    [CANARY],
    [{ status: 'released', rowCount: 1 }],
    [{ status: 'blind_result', rowCount: 1, rows: [CANARY] }],
    [{ status: 'blind_result', rowCount: '1' }],
    [{ status: 'blind_result', rowCount: Number.MAX_SAFE_INTEGER + 1 }],
    [{ status: 'blind_rejected', reason: CANARY }],
    [{ status: 'blind_error', sqlState: 'relation "x"' }],
    [{ status: 'blind_error', sqlState: '42703', error: CANARY }],
    [{ status: 'blind_error', sqlState: '42703', reason: 'timeout' }],
    [{ status: 'blind_error' }],
  ])('collapses %j to internal_error', (value) => {
    expect(serializeBlindResponse(value)).toStrictEqual({ status: 'blind_error', reason: 'internal_error' });
  });

  it('does not read error messages, details or hints', () => {
    const error = pgError('42703');
    expect(JSON.stringify(blindErrorResponse(error))).toBe('{"status":"blind_error","sqlState":"42703"}');
  });
});
