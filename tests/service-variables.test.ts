import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../server/pgadmin', () => ({ listProfiles: vi.fn(), resolveConnection: vi.fn(async () => ({ name: 'fixture' })) }));
vi.mock('../server/queryRunner', () => ({ runQuery: vi.fn(), runReadOnlyQuery: vi.fn(), countRows: vi.fn() }));

import { serializeBlindResponse } from '../server/blind';
import { countRows, runQuery } from '../server/queryRunner';
import { ProxyService, VariablesRequiredError } from '../server/service';
import type { PgsqlTab } from '../src/shared/types';

const SECRET = 'Ms.Hidden@School.example';
const TEMPLATE = 'select id, email from teachers where lower(email) = lower({{teacher_email}}) or alias = {{teacher_email}}';
const request = { profile: 'fixture', database: 'app', sql: TEMPLATE, description: 'Find the teacher by {{teacher_email}}.', classification: 'read' as const };

const pgsqlTab = (service: ProxyService) => service.snapshot().tabs[0] as PgsqlTab;
const requesterView = (value: unknown) => JSON.stringify(value);

beforeEach(() => {
  vi.mocked(runQuery).mockReset();
  vi.mocked(countRows).mockReset();
});

describe('ProxyService variables', () => {
  it('blocks approval while a variable has no value, naming only the variable', async () => {
    const service = new ProxyService();
    const { tabId } = service.startPgsqlSubmission(request);
    expect(pgsqlTab(service)).toMatchObject({ variables: ['teacher_email'], detectedClassification: 'read' });

    const blocked = service.approveTab(tabId, false);
    await expect(blocked).rejects.toBeInstanceOf(VariablesRequiredError);
    await expect(blocked).rejects.toThrow('variables_required: teacher_email');
    expect(pgsqlTab(service).status).toBe('waiting_user');
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('binds the value as a parameter and releases only names, never the value', async () => {
    vi.mocked(runQuery).mockResolvedValueOnce({
      columns: [{ name: 'id' }, { name: 'email' }],
      rows: [{ id: 7, email: SECRET.toLowerCase() }],
      rowCount: 1,
      durationMs: 1,
    });
    const service = new ProxyService();
    const { tabId, response } = service.startPgsqlSubmission(request);
    service.setVariable('teacher_email', SECRET);
    await service.approveTab(tabId, false);

    expect(runQuery).toHaveBeenCalledWith(
      expect.anything(),
      'select id, email from teachers where lower(email) = lower($1) or alias = $1',
      true,
      [SECRET],
    );
    const tab = pgsqlTab(service);
    expect(tab.sql).toBe(TEMPLATE);
    expect(tab.variableHashes?.teacher_email).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(tab.variableColumns).toEqual(['email']);
    expect(tab.filtered?.filteredColumns).toContain('email');
    // The tab is the request history: it keeps the template and the hash, not the value.
    expect(requesterView({ ...tab, result: undefined, filtered: undefined })).not.toContain(SECRET);

    service.releaseTab(tabId, true);
    const released = await response;
    expect(released).toMatchObject({ status: 'released', variables: ['teacher_email'] });
    expect(requesterView(released).toLowerCase()).not.toContain(SECRET.toLowerCase());
  });

  it('masks the value in a database error and sends the template SQL', async () => {
    vi.mocked(runQuery).mockRejectedValueOnce(new Error(`invalid input syntax for type uuid: "${SECRET}"`));
    const service = new ProxyService();
    const { tabId, response } = service.startPgsqlSubmission(request);
    service.setVariable('teacher_email', SECRET);
    await service.approveTab(tabId, false);
    expect(pgsqlTab(service)).toMatchObject({ status: 'error', error: 'invalid input syntax for type uuid: "{{teacher_email}}"' });

    service.sendError(tabId, true);
    const sent = await response;
    expect(sent).toEqual({
      status: 'error',
      tabId,
      proxyType: 'pgsql',
      error: 'invalid input syntax for type uuid: "{{teacher_email}}"',
      sql: TEMPLATE,
      variables: ['teacher_email'],
    });
    expect(requesterView(sent)).not.toContain(SECRET);
  });

  it('does not include the value when a request is cancelled or sent back', async () => {
    const service = new ProxyService();
    service.setVariable('teacher_email', SECRET);
    const cancelled = service.startPgsqlSubmission(request);
    service.cancelTab(cancelled.tabId);
    const revised = service.startPgsqlSubmission(request);
    service.requestRevision(revised.tabId, 'Narrow it.');
    expect(requesterView([await cancelled.response, await revised.response])).not.toContain(SECRET);
  });

  it('reuses a value across requests and lists or clears variables without values', async () => {
    vi.mocked(runQuery).mockResolvedValue({ columns: [{ name: 'n' }], rows: [{ n: 1 }], rowCount: 1, durationMs: 1 });
    const service = new ProxyService();
    service.setVariable('teacher_email', SECRET);
    const first = service.startPgsqlSubmission(request);
    const second = service.startPgsqlSubmission({ ...request, sql: 'select count(*) as n from logins where email = {{teacher_email}} and day = {{day}}' });
    await service.approveTab(first.tabId, false);
    expect(service.listVariables()).toEqual([{ name: 'day', hasValue: false }, { name: 'teacher_email', hasValue: true }]);
    expect(requesterView(service.listVariables())).not.toContain(SECRET);

    service.clearVariables('teacher_email');
    await expect(service.approveTab(second.tabId, false)).rejects.toThrow('variables_required: teacher_email, day');
    service.setVariable('day', '2026-12-10');
    service.clearVariables();
    expect(service.listVariables().every((variable) => !variable.hasValue)).toBe(true);
    expect(service.snapshot().variables).toEqual({});
  });

  it('refuses to run SQL with a variable in a literal or comment, and rejects bad names or empty values', async () => {
    const service = new ProxyService();
    const tab = service.createPgsqlTab({ ...request, sql: "select id from teachers where email = '{{teacher_email}}'" });
    expect(tab.variableError).toContain('quoted string');
    expect(tab.detectedClassification).toBe('ambiguous');
    await expect(service.approveTab(tab.id, true)).rejects.toThrow('quoted string');
    expect(() => service.setVariable('Bad-Name', 'x')).toThrow();
    expect(() => service.setVariable('ok', '')).toThrow();
    expect(runQuery).not.toHaveBeenCalled();
  });
});

describe('blind mode with variables', () => {
  const blindRequest = { profile: 'fixture', database: 'app', sql: TEMPLATE, description: 'Count the teacher rows.' };

  it('runs only once every variable has a value, and reports missing names only', async () => {
    const service = new ProxyService();
    service.enableBlind(30, 'ui');
    await expect(service.runBlind(blindRequest)).resolves.toEqual({
      status: 'blind_rejected',
      reason: 'variables_required',
      variables: ['teacher_email'],
    });
    expect(countRows).not.toHaveBeenCalled();

    vi.mocked(countRows).mockResolvedValueOnce(1);
    service.setVariable('teacher_email', SECRET);
    const response = await service.runBlind(blindRequest);
    expect(response).toEqual({ status: 'blind_result', rowCount: 1 });
    expect(countRows).toHaveBeenCalledWith(
      expect.anything(),
      'select id, email from teachers where lower(email) = lower($1) or alias = $1',
      expect.any(Number),
      [SECRET],
    );

    // The audit log keeps the template and a hash, never the value.
    const [ran, waited] = service.snapshot().blindLog;
    expect(ran).toMatchObject({ sql: TEMPLATE, variableHashes: { teacher_email: expect.stringMatching(/^sha256:[0-9a-f]{12}$/) } });
    expect(waited.variableHashes).toBeUndefined();
    expect(requesterView(service.snapshot().blindLog)).not.toContain(SECRET);
  });

  it('rejects SQL with a variable in a literal without running it', async () => {
    const service = new ProxyService();
    service.enableBlind(30, 'ui');
    service.setVariable('teacher_email', SECRET);
    await expect(service.runBlind({ ...blindRequest, sql: "select 1 where '{{teacher_email}}' = ''" }))
      .resolves.toEqual({ status: 'blind_rejected', reason: 'invalid_variables' });
    expect(countRows).not.toHaveBeenCalled();
  });

  it('lets only valid names through the blind allow-list', () => {
    expect(serializeBlindResponse({ status: 'blind_rejected', reason: 'variables_required', variables: ['a', 'b_2'] }))
      .toEqual({ status: 'blind_rejected', reason: 'variables_required', variables: ['a', 'b_2'] });
    for (const variables of [[SECRET], [], 'a', undefined]) {
      expect(serializeBlindResponse({ status: 'blind_rejected', reason: 'variables_required', variables }))
        .toEqual({ status: 'blind_error', reason: 'internal_error' });
    }
    expect(serializeBlindResponse({ status: 'blind_rejected', reason: 'read_only', variables: ['a'] }))
      .toEqual({ status: 'blind_error', reason: 'internal_error' });
  });
});
