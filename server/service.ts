import crypto from 'node:crypto';
import { canEditRequest, canRunRequest } from '../src/shared/requestLifecycle.js';
import { applyFilters, toggleExactFilter, toggleTabColumnFilter } from '../src/shared/filters.js';
import { bindSqlVariables, classifyTemplate, inspectSqlVariables, isVariableName } from '../src/shared/sqlVariables.js';
import { classifySql, isSingleStatement, runsReadOnly } from '../src/shared/sqlClassifier.js';
import {
  BLIND_DURATIONS_MINUTES,
  type ActionClassification,
  type AppStateSnapshot,
  type BlindEnabledBy,
  type BlindOffReason,
  type BlindLogEntry,
  type BlindRequest,
  type BlindRequestOutcome,
  type BlindResponse,
  type BlindSession,
  type BlindSubmitRequest,
  type CommandInstruction,
  type CommandResult,
  type CommandSubmitRequest,
  type CommandTab,
  type DatabaseEngine,
  type FilterRule,
  type PgsqlSubmitRequest,
  type PgsqlTab,
  type ProfileSummary,
  type ProxyResponse,
  type ProxyTab,
  type VariableStatus,
} from '../src/shared/types.js';
import { BLIND_TIMEOUT_MS, blindErrorResponse, blindRejected, serializeBlindResponse } from './blind.js';
import { passwordPromptReason, profileEngine, setSessionPassword } from './environments.js';
import { listProfiles, resolveConnection } from './pgadmin.js';
import { inspectStructure } from './pgsql.js';
import { countRows, runQuery } from './queryRunner.js';
import { loadFilters, saveFilters } from './store.js';
import { findVariableColumns, maskVariableValues, variableHash } from './variables.js';

export class DoubleConfirmationRequiredError extends Error {
  constructor() {
    super('double_confirmation_required');
  }
}

export class SensitiveOutputConfirmationRequiredError extends Error {
  constructor() {
    super('sensitive_output_confirmation_required');
  }
}

/** The agent asked for blind mode after a human switched it off in the UI; only a human can switch it back on. */
export class BlindSwitchedOffByHumanError extends Error {
  constructor() {
    super('blind_off_by_human: a person switched blind mode off in the UI; only a person can switch it on again there');
  }
}

export class BlindRequestNotFoundError extends Error {
  constructor() {
    super('blind_request_not_found');
  }
}

const BLIND_LOG_LIMIT = 200;

interface PendingBlindRequest {
  id: string;
  minutes: number;
  requestedAt: number;
  settle(outcome: BlindRequestOutcome): void;
}

interface ActiveBlindSession {
  enabledAt: number;
  expiresAt: number;
  enabledBy: BlindEnabledBy;
  timer: ReturnType<typeof setTimeout>;
}

/** The request uses variables that have no value yet. Carries names only. */
export class VariablesRequiredError extends Error {
  constructor(readonly names: string[]) {
    super(`variables_required: ${names.join(', ')}`);
  }
}

export class InvalidVariableError extends Error {}

type CommandInstructionWithoutSeq =
  | Omit<Extract<CommandInstruction, { type: 'run' }>, 'seq'>
  | Omit<Extract<CommandInstruction, { type: 'cancelled' }>, 'seq'>
  | Omit<Extract<CommandInstruction, { type: 'revision_requested' }>, 'seq'>
  | Omit<Extract<CommandInstruction, { type: 'released' }>, 'seq'>
  | Omit<Extract<CommandInstruction, { type: 'error' }>, 'seq'>;

export class ProxyService {
  private filters: FilterRule[] = loadFilters();
  private tabs: ProxyTab[] = [];
  private activeTabId: string | undefined;
  private attentionSeq = 0;
  private attentionTabId: string | undefined;
  private profiles: ProfileSummary[] = [];
  /** Reviewer-typed variable values. Memory only: never persisted, logged or sent to a requester. */
  private variableValues = new Map<string, string>();
  private uiClients = 0;
  private readonly listeners = new Set<(state: AppStateSnapshot) => void>();
  private readonly pgsqlWaiters = new Map<string, (response: ProxyResponse) => void>();
  private readonly commandInstructions = new Map<string, CommandInstruction>();
  private readonly commandSequences = new Map<string, number>();
  private blindSession: ActiveBlindSession | undefined;
  private blindOffReason: BlindOffReason | undefined;
  private blindRequest: PendingBlindRequest | undefined;
  private readonly blindQueues = new Map<string, Promise<unknown>>();
  private blindLog: BlindLogEntry[] = [];

  snapshot(): AppStateSnapshot {
    return {
      tabs: this.tabs,
      activeTabId: this.activeTabId,
      filters: this.filters,
      profiles: this.profiles,
      attentionSeq: this.attentionSeq,
      attentionTabId: this.attentionTabId,
      blindSession: this.blindStatus(),
      blindRequest: this.pendingBlindRequest(),
      blindLog: this.blindLog,
      variables: Object.fromEntries(this.variableValues),
    };
  }

  subscribe(listener: (state: AppStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  connectUi(): () => void {
    this.uiClients += 1;
    let connected = true;
    return () => {
      if (!connected) return;
      connected = false;
      this.uiClients = Math.max(0, this.uiClients - 1);
    };
  }

  hasUiClients(): boolean {
    return this.uiClients > 0;
  }

  async refreshProfiles(): Promise<void> {
    try {
      this.profiles = await listProfiles();
      this.broadcast();
    } catch {
      console.error('Could not load pgAdmin profiles.');
    }
  }

  createPgsqlTab(request?: Partial<PgsqlSubmitRequest>): PgsqlTab {
    const sql = request?.sql ?? '';
    const profile = request?.profile ?? '';
    const database = request?.database ?? '';
    const engine = profileEngine(profile);
    const tab: PgsqlTab = {
      id: this.makeId(request ? 'pgsql' : 'manual'),
      proxyType: 'pgsql',
      title: database || 'New SQL request',
      profile,
      database,
      sql,
      engine,
      description: request?.description?.trim() || undefined,
      source: request ? 'codex' : 'manual',
      status: request ? 'waiting_user' : 'draft',
      classification: request?.classification ?? 'read',
      ...sqlAnalysis(sql, engine),
      createdAt: new Date().toISOString(),
    };
    this.addTab(tab, Boolean(request));
    return tab;
  }

  createCommandTab(request: CommandSubmitRequest): CommandTab {
    const tab: CommandTab = {
      id: this.makeId('command'),
      proxyType: 'command',
      title: commandTitle(request.command),
      command: request.command,
      cwd: request.cwd,
      description: request.description.trim() || undefined,
      source: 'codex',
      status: 'waiting_user',
      classification: request.classification,
      createdAt: new Date().toISOString(),
    };
    this.commandSequences.set(tab.id, 0);
    this.addTab(tab, true);
    return tab;
  }

  submitPgsql(request: PgsqlSubmitRequest): Promise<ProxyResponse> {
    return this.startPgsqlSubmission(request).response;
  }

  startPgsqlSubmission(request: PgsqlSubmitRequest): { tabId: string; response: Promise<ProxyResponse> } {
    const tab = this.createPgsqlTab(request);
    const response = new Promise<ProxyResponse>((resolve) => this.pgsqlWaiters.set(tab.id, resolve));
    return { tabId: tab.id, response };
  }

  /** The submitting CLI went away: nothing can receive this tab's result anymore. */
  abandonPgsql(tabId: string): void {
    if (!this.pgsqlWaiters.delete(tabId)) return;
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab || ['released', 'cancelled', 'revision_requested', 'error_sent'].includes(tab.status)) return;
    if (['running', 'executed', 'error'].includes(tab.status)) {
      this.updateTab(tabId, { requesterDisconnected: true });
      return;
    }
    this.updateTab(tabId, {
      status: 'cancelled',
      error: 'The requester disconnected before execution. This request will not run.',
      passwordRequiredFor: undefined,
    });
  }

  setActiveTab(tabId: string): void {
    if (!this.tabs.some((tab) => tab.id === tabId)) return;
    this.activeTabId = tabId;
    this.broadcast();
  }

  updatePgsql(tabId: string, sql: string): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab || !canEditRequest(tab)) return;
    this.updateTab(tabId, {
      sql,
      ...sqlAnalysis(sql, tab.engine),
      // A read-only choice was made for the old SQL; new SQL starts from detection again.
      readOnlyOverride: sql === tab.sql ? tab.readOnlyOverride : undefined,
      status: tab.status === 'waiting_user' ? 'waiting_user' : 'draft',
      error: undefined,
      result: undefined,
      filtered: undefined,
    });
  }

  updateConnection(tabId: string, profile: string, database: string): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab || !canEditRequest(tab)) return;
    const engine = profileEngine(profile);
    const analysis = sqlAnalysis(tab.sql, engine);
    this.updateTab(tabId, {
      profile,
      database,
      engine,
      ...analysis,
      readOnlyOverride: analysis.detectedClassification === tab.detectedClassification ? tab.readOnlyOverride : undefined,
      title: database || profile || 'New SQL request',
      passwordRequiredFor: undefined,
      error: undefined,
      status: tab.source === 'codex' ? 'waiting_user' : 'draft',
    });
  }

  updateCommand(tabId: string, command: string, cwd: string): void {
    const tab = this.getTab(tabId, 'command');
    if (!tab || !canEditRequest(tab)) return;
    this.updateTab(tabId, {
      command,
      cwd,
      title: commandTitle(command),
      error: undefined,
      result: undefined,
      status: 'waiting_user',
    });
  }

  updateClassification(tabId: string, classification: ActionClassification): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || !canEditRequest(tab) || !isClassification(classification)) return;
    this.updateTab(tabId, { classification });
  }

  async approveTab(tabId: string, doubleConfirmed: boolean): Promise<void> {
    const candidate = this.tabs.find((item) => item.id === tabId);
    if (!candidate || !canRunRequest(candidate)) return;
    this.refreshEngine(tabId);
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    if (!canRunRequest(tab)) return;
    if (requiresDoubleConfirmation(tab) && !doubleConfirmed) throw new DoubleConfirmationRequiredError();

    if (tab.proxyType === 'command') {
      if (!tab.command.trim() || !tab.cwd.trim()) {
        this.updateTab(tabId, { status: 'error', error: 'Command and working directory are required.' });
        return;
      }
      this.updateTab(tabId, { status: 'running', error: undefined, result: undefined });
      this.issueCommandInstruction(tabId, { type: 'run', command: tab.command, cwd: tab.cwd });
      return;
    }

    if (!tab.profile.trim() || !tab.database.trim() || !tab.sql.trim()) {
      this.updateTab(tabId, { status: 'error', error: 'Profile, database and SQL are required.' });
      return;
    }
    if (tab.variableError) throw new InvalidVariableError(tab.variableError);
    const missing = (tab.variables ?? []).filter((name) => !this.variableValues.has(name));
    if (missing.length) throw new VariablesRequiredError(missing);
    const boundValues = Object.fromEntries((tab.variables ?? []).map((name) => [name, this.variableValues.get(name)!]));
    const bound = bindSqlVariables(tab.sql, tab.engine, boundValues);
    const variableHashes = bound.names.length
      ? Object.fromEntries(bound.names.map((name) => [name, variableHash(boundValues[name])]))
      : undefined;
    this.updateTab(tabId, { status: 'running', error: undefined, variableHashes });
    try {
      const connection = await resolveConnection(tab.profile, tab.database);
      const result = await runQuery(connection, bound.text, runsReadOnly(tab), bound.params);
      const current = this.getTab(tabId, 'pgsql');
      if (current?.status === 'running') {
        // Cells that repeat a variable's value are hidden in this tab; the reviewer can show them again.
        const variableColumns = findVariableColumns(result, boundValues);
        const filterHiddenColumns = [...new Set([...(current.filterHiddenColumns ?? []), ...variableColumns])];
        const filterExemptColumns = (current.filterExemptColumns ?? []).filter((column) => !variableColumns.includes(column));
        this.updateTab(tabId, {
          status: 'executed',
          result,
          error: undefined,
          variableColumns: variableColumns.length ? variableColumns : undefined,
          filterHiddenColumns,
          filterExemptColumns,
        });
      }
    } catch (error) {
      const current = this.getTab(tabId, 'pgsql');
      if (current?.status !== 'running') return;
      const reason = passwordPromptReason(tab.profile, error);
      if (reason && !current.requesterDisconnected) {
        this.updateTab(tabId, {
          status: tab.source === 'codex' ? 'waiting_user' : 'draft',
          error: reason === 'rejected'
            ? `The password for environment "${tab.profile}" was rejected. Enter it again.`
            : `Password required for environment "${tab.profile}".`,
          passwordRequiredFor: tab.profile,
        });
        return;
      }
      // Database errors can quote a bound value back (for example a duplicate key); mask it as {{name}}.
      const message = maskVariableValues(safeError(error), boundValues);
      this.updateTab(tabId, { status: 'error', error: message });
    }
  }

  provideEnvironmentPassword(tabId: string, password: string): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab?.passwordRequiredFor || !canEditRequest(tab)) throw new Error('This tab is not waiting for a password.');
    setSessionPassword(tab.passwordRequiredFor, password);
    this.updateTab(tabId, { passwordRequiredFor: undefined, error: undefined });
  }

  /** Turning read-only off lets the SQL write, so it needs the reviewer's double check; turning it on does not. */
  setReadOnly(tabId: string, readOnly: boolean, confirmed: boolean): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab || !canEditRequest(tab)) return;
    if (!readOnly && !confirmed) throw new DoubleConfirmationRequiredError();
    this.updateTab(tabId, {
      readOnlyOverride: readOnly === (tab.detectedClassification === 'read') ? undefined : readOnly,
    });
  }

  storeCommandResult(tabId: string, result: CommandResult): void {
    const tab = this.getTab(tabId, 'command');
    if (!tab || tab.status !== 'running') return;
    this.updateTab(tabId, { status: 'executed', result: normalizeCommandResult(result), error: undefined });
  }

  cancelTab(tabId: string): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    this.updateTab(tabId, { status: 'cancelled' });
    if (tab.proxyType === 'command') this.issueCommandInstruction(tabId, { type: 'cancelled' });
    else this.finishPgsql(tabId, { status: 'cancelled', tabId, proxyType: 'pgsql' });
  }

  requestRevision(tabId: string, explanation: string): void {
    const feedback = explanation.trim();
    if (!feedback) throw new Error('An explanation is required.');
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    this.updateTab(tabId, { status: 'revision_requested', feedback });
    if (tab.proxyType === 'command') {
      this.issueCommandInstruction(tabId, { type: 'revision_requested', explanation: feedback });
    } else {
      this.finishPgsql(tabId, {
        status: 'revision_requested',
        tabId,
        proxyType: 'pgsql',
        explanation: feedback,
      });
    }
  }

  releaseTab(tabId: string, sensitiveDataConfirmed: boolean): void {
    if (!sensitiveDataConfirmed) throw new SensitiveOutputConfirmationRequiredError();
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || tab.status !== 'executed') return;

    if (tab.proxyType === 'pgsql') {
      if (!tab.filtered) return;
      this.updateTab(tabId, { status: 'released', releasedAt: new Date().toISOString() });
      this.finishPgsql(tabId, {
        status: 'released',
        tabId,
        proxyType: 'pgsql',
        result: tab.filtered,
        ...(tab.variables?.length ? { variables: tab.variables } : {}),
      });
      return;
    }

    if (!tab.result) return;
    this.updateTab(tabId, { status: 'released', releasedAt: new Date().toISOString() });
    this.issueCommandInstruction(tabId, { type: 'released' });
  }

  /** Returns a failed request's error to the waiting requester, after the same sensitive-data check as output. */
  sendError(tabId: string, sensitiveDataConfirmed: boolean): void {
    if (!sensitiveDataConfirmed) throw new SensitiveOutputConfirmationRequiredError();
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || tab.status !== 'error' || !tab.error) return;
    const error = tab.error;
    this.updateTab(tabId, { status: 'error_sent', releasedAt: new Date().toISOString() });
    if (tab.proxyType === 'command') this.issueCommandInstruction(tabId, { type: 'error', error });
    else {
      this.finishPgsql(tabId, {
        status: 'error',
        tabId,
        proxyType: 'pgsql',
        error,
        sql: tab.sql,
        ...(tab.variables?.length ? { variables: tab.variables } : {}),
      });
    }
  }

  /** Cancels every open request so waiting agents hear about it before the server stops. */
  cancelAllOpen(): { cancelled: number; commands: number } {
    this.settleBlindRequest(this.blindRequest?.id, 'cancelled');
    let cancelled = 0;
    let commands = 0;
    for (const tab of [...this.tabs]) {
      if (['released', 'cancelled', 'revision_requested', 'error_sent'].includes(tab.status)) continue;
      this.cancelTab(tab.id);
      cancelled += 1;
      if (tab.proxyType === 'command') commands += 1;
    }
    return { cancelled, commands };
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    if (!['released', 'cancelled', 'revision_requested', 'error_sent'].includes(tab.status)) this.cancelTab(tabId);
    const index = this.tabs.findIndex((item) => item.id === tabId);
    this.tabs = this.tabs.filter((item) => item.id !== tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.tabs[Math.max(0, index - 1)]?.id ?? this.tabs[0]?.id;
    }
    this.broadcast();
  }

  commandInstruction(tabId: string, afterSeq: number): CommandInstruction | undefined {
    const instruction = this.commandInstructions.get(tabId);
    return instruction && instruction.seq > afterSeq ? instruction : undefined;
  }

  saveFilters(nextFilters: FilterRule[]): void {
    this.filters = nextFilters;
    saveFilters(this.filters);
    this.reapplyFilters();
  }

  quickFilter(columnName: string): void {
    this.filters = toggleExactFilter(this.filters, columnName);
    saveFilters(this.filters);
    this.reapplyFilters();
  }

  toggleTabColumnFilter(tabId: string, columnName: string): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab || !columnName) return;
    const next = toggleTabColumnFilter(columnName, this.filters, tab.filterExemptColumns ?? [], tab.filterHiddenColumns ?? []);
    this.updateTab(tabId, { filterExemptColumns: next.exemptColumns, filterHiddenColumns: next.hiddenColumns });
  }

  inspect = inspectStructure;

  /** Sets a variable for this session. Only the UI may call this: requesters can list and clear, never set. */
  setVariable(name: string, value: string): void {
    if (!isVariableName(name)) throw new InvalidVariableError('Variable names use lowercase letters, digits and underscores, starting with a letter or underscore.');
    if (!value) throw new InvalidVariableError('A variable value cannot be empty; clear the variable instead.');
    this.variableValues.set(name, value);
    this.broadcast();
  }

  /** Clears one variable, or all of them without a name. */
  clearVariables(name?: string): void {
    if (name === undefined) this.variableValues.clear();
    else this.variableValues.delete(name);
    this.broadcast();
  }

  /** Every variable that has a value or appears in an open request, without values. */
  listVariables(): VariableStatus[] {
    const names = new Set(this.variableValues.keys());
    for (const tab of this.tabs) if (tab.proxyType === 'pgsql') for (const name of tab.variables ?? []) names.add(name);
    return [...names].sort().map((name) => ({ name, hasValue: this.variableValues.has(name) }));
  }

  /**
   * Opens a time-limited blind window for every profile and database. Only a human opens it: from the UI
   * directly, or by confirming the agent's request (`requestBlind`). Re-enabling restarts the window with
   * the new duration.
   */
  enableBlind(minutes: number, enabledBy: BlindEnabledBy): BlindSession {
    if (!isBlindDuration(minutes)) throw new Error('Unsupported blind mode duration.');
    this.clearBlindSession();
    const enabledAt = Date.now();
    const expiresAt = enabledAt + minutes * 60_000;
    const timer = setTimeout(() => this.disableBlind('expired'), expiresAt - enabledAt);
    timer.unref?.();
    this.blindSession = { enabledAt, expiresAt, enabledBy, timer };
    this.blindOffReason = undefined;
    // A human who opens the window directly has answered any request still waiting.
    if (enabledBy === 'ui') this.settleBlindRequest(this.blindRequest?.id, 'cancelled');
    this.broadcast();
    return this.blindStatus()!;
  }

  /**
   * The agent's `proxydiablo blind on`: it asks for a window, and a human confirms or declines it in the UI,
   * seeing the duration. The agent cannot open a window on its own. After a human switched blind mode off in
   * the UI, the agent cannot even ask until a human switches it on again there. A newer request replaces a
   * waiting one, which ends as `cancelled`.
   */
  requestBlind(minutes: number): { id: string; decision: Promise<BlindRequestOutcome> } {
    if (!isBlindDuration(minutes)) throw new Error('Unsupported blind mode duration.');
    if (this.blindLastOff() === 'ui') throw new BlindSwitchedOffByHumanError();
    this.settleBlindRequest(this.blindRequest?.id, 'cancelled');
    const id = this.makeId('blind-request');
    let settle!: (outcome: BlindRequestOutcome) => void;
    const decision = new Promise<BlindRequestOutcome>((resolve) => { settle = resolve; });
    this.blindRequest = { id, minutes, requestedAt: Date.now(), settle };
    this.broadcast();
    return { id, decision };
  }

  /** A human confirms the agent's request in the UI, which opens the window for the requested duration. */
  confirmBlindRequest(id: string): BlindSession {
    const request = this.blindRequest;
    if (!request || request.id !== id) throw new BlindRequestNotFoundError();
    this.blindRequest = undefined;
    const session = this.enableBlind(request.minutes, 'cli');
    request.settle('confirmed');
    return session;
  }

  declineBlindRequest(id: string): void {
    if (!this.blindRequest || this.blindRequest.id !== id) throw new BlindRequestNotFoundError();
    this.settleBlindRequest(id, 'declined');
  }

  /** The agent stopped waiting (its CLI exited or timed out), so its request leaves the UI. */
  cancelBlindRequest(id: string): void {
    this.settleBlindRequest(id, 'cancelled');
  }

  disableBlind(reason: BlindOffReason): void {
    if (!this.clearBlindSession()) return;
    this.blindOffReason = reason;
    this.broadcast();
  }

  /** Why the last blind window ended. After `ui`, the agent cannot ask for a new window. */
  blindLastOff(): BlindOffReason | null {
    return this.blindSession ? null : this.blindOffReason ?? null;
  }

  /** The active blind window, or null when blind mode is off. */
  blindStatus(): BlindSession | null {
    const session = this.blindSession;
    if (!session || session.expiresAt <= Date.now()) return null;
    return {
      enabledAt: new Date(session.enabledAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      enabledBy: session.enabledBy,
    };
  }

  /**
   * Runs one read without human review and returns only a row count. Never throws: every outcome,
   * including unexpected failures, goes through serializeBlindResponse, which admits only an integer,
   * a closed reason or a SQLSTATE code.
   */
  async runBlind(request: BlindSubmitRequest): Promise<BlindResponse> {
    let response: BlindResponse;
    let variableHashes: Record<string, string> | undefined;
    try {
      // One blind query at a time per profile, so an unattended investigation cannot pile load on a database.
      const previous = this.blindQueues.get(request.profile) ?? Promise.resolve();
      const run = previous.then(() => this.executeBlind(request, (hashes) => { variableHashes = hashes; }));
      const settled = run.catch(() => undefined);
      this.blindQueues.set(request.profile, settled);
      void settled.then(() => {
        if (this.blindQueues.get(request.profile) === settled) this.blindQueues.delete(request.profile);
      });
      response = serializeBlindResponse(await run);
    } catch {
      response = serializeBlindResponse(undefined);
    }
    this.recordBlind(request, response, variableHashes);
    return response;
  }

  private async executeBlind(
    request: BlindSubmitRequest,
    recordHashes: (hashes: Record<string, string>) => void,
  ): Promise<BlindResponse> {
    const { profile, database } = request;
    if (!this.isBlindActive()) return blindRejected('blind_not_enabled');
    const engine = profileEngine(profile);

    // Variables run only with values the reviewer already gave in this session; nobody is asked mid-query.
    let bound: ReturnType<typeof bindSqlVariables>;
    try {
      bound = bindSqlVariables(request.sql, engine);
    } catch {
      return blindRejected('invalid_variables');
    }
    const missing = bound.names.filter((name) => !this.variableValues.has(name));
    if (missing.length) return { status: 'blind_rejected', reason: 'variables_required', variables: missing };
    if (bound.names.length) {
      const values = Object.fromEntries(bound.names.map((name) => [name, this.variableValues.get(name)!]));
      bound = bindSqlVariables(request.sql, engine, values);
      recordHashes(Object.fromEntries(bound.names.map((name) => [name, variableHash(values[name])])));
    }
    const sql = bound.text;
    if (!isSingleStatement(sql, engine)) return blindRejected('single_statement_required');
    if (classifySql(sql, engine) !== 'read') return blindRejected('read_only');

    let rowCount: number;
    try {
      const connection = await resolveConnection(profile, database);
      rowCount = await countRows(connection, sql, BLIND_TIMEOUT_MS, bound.params);
    } catch (error) {
      if (!this.isBlindActive()) return blindRejected('blind_not_enabled');
      if (passwordPromptReason(profile, error)) return { status: 'blind_error', reason: 'password_required' };
      return blindErrorResponse(error);
    }
    // A human who switches blind mode off mid-query also withholds that query's count.
    if (!this.isBlindActive()) return blindRejected('blind_not_enabled');
    return { status: 'blind_result', rowCount };
  }

  private pendingBlindRequest(): BlindRequest | null {
    const request = this.blindRequest;
    if (!request) return null;
    return { id: request.id, minutes: request.minutes, requestedAt: new Date(request.requestedAt).toISOString() };
  }

  private settleBlindRequest(id: string | undefined, outcome: BlindRequestOutcome): void {
    const request = this.blindRequest;
    if (!request || request.id !== id) return;
    this.blindRequest = undefined;
    request.settle(outcome);
    this.broadcast();
  }

  private isBlindActive(): boolean {
    return Boolean(this.blindSession && this.blindSession.expiresAt > Date.now());
  }

  private clearBlindSession(): boolean {
    const session = this.blindSession;
    if (!session) return false;
    clearTimeout(session.timer);
    this.blindSession = undefined;
    return true;
  }

  /** The audit log keeps the request and the already-serialized response; rows never exist here. */
  private recordBlind(request: BlindSubmitRequest, response: BlindResponse, variableHashes?: Record<string, string>): void {
    const entry: BlindLogEntry = {
      id: this.makeId('blind'),
      at: new Date().toISOString(),
      profile: request.profile,
      database: request.database,
      description: request.description,
      sql: request.sql,
      ...(variableHashes ? { variableHashes } : {}),
      response,
    };
    this.blindLog = [entry, ...this.blindLog].slice(0, BLIND_LOG_LIMIT);
    this.broadcast();
  }

  /** environments.json may have changed the profile's engine since the SQL was classified. */
  private refreshEngine(tabId: string): void {
    const tab = this.getTab(tabId, 'pgsql');
    if (!tab) return;
    const engine = profileEngine(tab.profile);
    const analysis = sqlAnalysis(tab.sql, engine);
    if (
      engine !== (tab.engine ?? 'postgresql')
      || analysis.detectedClassification !== tab.detectedClassification
      || analysis.variableError !== tab.variableError
    ) {
      this.updateTab(tabId, { engine, ...analysis, readOnlyOverride: undefined });
    }
  }

  private addTab(tab: ProxyTab, requestAttention: boolean): void {
    this.tabs = [...this.tabs, tab];
    this.activeTabId = tab.id;
    if (requestAttention) {
      this.attentionSeq += 1;
      this.attentionTabId = tab.id;
    }
    this.broadcast();
  }

  private getTab(tabId: string, proxyType: 'pgsql'): PgsqlTab | undefined;
  private getTab(tabId: string, proxyType: 'command'): CommandTab | undefined;
  private getTab(tabId: string, proxyType: ProxyTab['proxyType']): ProxyTab | undefined {
    return this.tabs.find((tab) => tab.id === tabId && tab.proxyType === proxyType);
  }

  private updateTab(tabId: string, patch: Partial<PgsqlTab> | Partial<CommandTab>): void {
    this.tabs = this.tabs.map((tab) => {
      if (tab.id !== tabId) return tab;
      const updated = { ...tab, ...patch } as ProxyTab;
      if (updated.proxyType === 'pgsql' && updated.result) {
        updated.filtered = applyFilters(
          updated.result,
          this.filters,
          updated.filterExemptColumns ?? [],
          updated.filterHiddenColumns ?? [],
        );
      }
      return updated;
    });
    this.broadcast();
  }

  private reapplyFilters(): void {
    this.tabs = this.tabs.map((tab) => tab.proxyType === 'pgsql' && tab.result
      ? { ...tab, filtered: applyFilters(tab.result, this.filters, tab.filterExemptColumns ?? [], tab.filterHiddenColumns ?? []) }
      : tab);
    this.broadcast();
  }

  private issueCommandInstruction(
    tabId: string,
    instruction: CommandInstructionWithoutSeq,
  ): void {
    const seq = (this.commandSequences.get(tabId) ?? 0) + 1;
    this.commandSequences.set(tabId, seq);
    this.commandInstructions.set(tabId, { ...instruction, seq } as CommandInstruction);
  }

  private finishPgsql(tabId: string, response: ProxyResponse): void {
    this.pgsqlWaiters.get(tabId)?.(response);
    this.pgsqlWaiters.delete(tabId);
  }

  private makeId(prefix: string): string {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  }

  private broadcast(): void {
    const state = this.snapshot();
    for (const listener of this.listeners) listener(state);
  }
}

export function requiresDoubleConfirmation(tab: ProxyTab): boolean {
  return tab.classification === 'write'
    || (tab.proxyType === 'pgsql' && (tab.detectedClassification !== 'read' || !runsReadOnly(tab)));
}

/** Classification of the SQL as it runs (variables as bind placeholders) and the variables it uses. */
function sqlAnalysis(sql: string, engine: DatabaseEngine | undefined): Pick<PgsqlTab, 'detectedClassification' | 'variables' | 'variableError'> {
  const { names, error } = inspectSqlVariables(sql, engine);
  return {
    detectedClassification: classifyTemplate(sql, engine),
    variables: names.length ? names : undefined,
    variableError: error,
  };
}

function normalizeCommandResult(result: CommandResult): CommandResult {
  let outputKind: CommandResult['outputKind'] = 'text';
  if (result.stdout.trim()) {
    try {
      JSON.parse(result.stdout);
      outputKind = 'json';
    } catch {
      // Non-JSON output stays text.
    }
  }
  return { ...result, outputKind };
}

function commandTitle(command: string): string {
  const firstLine = command.trim().split(/\r?\n/, 1)[0] || 'Command';
  return firstLine.length > 48 ? `${firstLine.slice(0, 45)}...` : firstLine;
}

function isClassification(value: string): value is ActionClassification {
  return value === 'read' || value === 'write';
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBlindDuration(minutes: number): boolean {
  return (BLIND_DURATIONS_MINUTES as readonly number[]).includes(minutes);
}
