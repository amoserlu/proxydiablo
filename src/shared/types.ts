export type ProxyKind = 'pgsql' | 'command';
export type ActionClassification = 'read' | 'write';
export type ProxySource = 'codex' | 'manual';

export type ProxyStatus =
  | 'draft'
  | 'waiting_user'
  | 'running'
  | 'executed'
  | 'released'
  | 'cancelled'
  | 'revision_requested'
  | 'error'
  | 'error_sent';

export type SqlClassification = 'read' | 'write' | 'ambiguous';
export type DatabaseEngine = 'postgresql' | 'mysql';

export interface ProfileSummary {
  id: number;
  name: string;
  selector?: string;
  host?: string;
  port?: number;
  username?: string;
  maintenanceDb?: string;
  engine?: DatabaseEngine;
}

export interface QueryColumn {
  name: string;
  dataTypeID?: number;
}

export interface QueryResult {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  rowCount: number;
  command?: string;
  durationMs: number;
}

export interface FilterRule {
  id: string;
  pattern: string;
  mode: 'exact' | 'glob';
  enabled: boolean;
  createdAt: string;
}

export interface FilteredResult extends QueryResult {
  filteredColumns: string[];
  rows: Record<string, unknown>[];
}

interface BaseProxyTab {
  id: string;
  proxyType: ProxyKind;
  title: string;
  description?: string;
  source: ProxySource;
  status: ProxyStatus;
  classification: ActionClassification;
  error?: string;
  feedback?: string;
  releasedAt?: string;
  createdAt: string;
}

export interface PgsqlTab extends BaseProxyTab {
  proxyType: 'pgsql';
  profile: string;
  database: string;
  sql: string;
  /** Absent on tabs created before engines existed; treated as PostgreSQL. */
  engine?: DatabaseEngine;
  detectedClassification: SqlClassification;
  result?: QueryResult;
  filtered?: FilteredResult;
  /** Columns a filter rule matches but this tab shows anyway. */
  filterExemptColumns?: string[];
  /** Columns no filter rule matches but this tab hides anyway. */
  filterHiddenColumns?: string[];
  /** The reviewer's choice of read-only transaction; absent means automatic (only detected reads). */
  readOnlyOverride?: boolean;
  passwordRequiredFor?: string;
  requesterDisconnected?: boolean;
  /** `{{name}}` variables in the SQL, in order of first appearance. */
  variables?: string[];
  /** Why the SQL's variables cannot be bound; the request cannot run until it is fixed. */
  variableError?: string;
  /** Short hashes of the values bound at execution, so a run can be identified without keeping the value. */
  variableHashes?: Record<string, string>;
  /** Result columns with a cell that holds a variable's value; hidden in this tab unless the reviewer shows them. */
  variableColumns?: string[];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  outputKind: 'json' | 'text';
}

export interface CommandTab extends BaseProxyTab {
  proxyType: 'command';
  command: string;
  cwd: string;
  result?: CommandResult;
}

export type ProxyTab = PgsqlTab | CommandTab;

export interface AppStateSnapshot {
  tabs: ProxyTab[];
  activeTabId?: string;
  filters: FilterRule[];
  profiles: ProfileSummary[];
  attentionSeq: number;
  attentionTabId?: string;
  blindSession: BlindSession | null;
  blindRequest: BlindRequest | null;
  blindLog: BlindLogEntry[];
  /** Variable values typed by the reviewer for this session. Only the UI receives them. */
  variables: Record<string, string>;
}

/**
 * Who opened the blind window: a human in the UI, or the agent through the CLI. A window the agent asked for
 * is still confirmed by a human in the UI; `cli` records who asked.
 */
export type BlindEnabledBy = 'ui' | 'cli';

/** The agent's request to open a blind window (`proxydiablo blind on`), waiting for a human in the UI. */
export interface BlindRequest {
  id: string;
  minutes: number;
  requestedAt: string;
}

/** What happened to the agent's request: a human confirmed or declined it, or it ended unanswered. */
export const BLIND_REQUEST_OUTCOMES = ['confirmed', 'declined', 'cancelled'] as const;
export type BlindRequestOutcome = typeof BLIND_REQUEST_OUTCOMES[number];

/** How the last blind window ended: it expired, or the human (ui) or the agent (cli) switched it off. */
export type BlindOffReason = 'expired' | 'ui' | 'cli';

/** A time-limited window in which reads on every profile run unreviewed and return only a row count. */
export interface BlindSession {
  enabledAt: string;
  expiresAt: string;
  enabledBy: BlindEnabledBy;
}

export const BLIND_REASONS = [
  'blind_not_enabled',
  'single_statement_required',
  'read_only',
  'password_required',
  'connection_failed',
  'timeout',
  'internal_error',
  'variables_required',
  'invalid_variables',
] as const;
export type BlindReason = typeof BLIND_REASONS[number];

export const BLIND_DURATIONS_MINUTES = [15, 30, 60] as const;

export interface BlindSubmitRequest {
  profile: string;
  database: string;
  sql: string;
  description: string;
}

/** Everything blind mode can ever return: an integer, a closed enum or a five-character SQLSTATE. */
export type BlindResponse =
  | { status: 'blind_result'; rowCount: number }
  | { status: 'blind_rejected'; reason: BlindReason; variables?: string[] }
  | { status: 'blind_error'; sqlState?: string; reason?: BlindReason };

export interface BlindLogEntry {
  id: string;
  at: string;
  profile: string;
  database: string;
  description: string;
  /** The SQL as the agent sent it: `{{variables}}` stay as names. */
  sql: string;
  /** Short hashes of the variable values the query ran with; never the values. */
  variableHashes?: Record<string, string>;
  response: BlindResponse;
}

export interface VariableStatus {
  name: string;
  hasValue: boolean;
}

export interface PgsqlSubmitRequest {
  profile: string;
  database: string;
  sql: string;
  description: string;
  classification: ActionClassification;
}

export interface CommandSubmitRequest {
  command: string;
  cwd: string;
  description: string;
  classification: ActionClassification;
}

export type ReleasedResult = FilteredResult | CommandResult;

export type ProxyResponse =
  | { status: 'released'; tabId: string; proxyType: ProxyKind; result: ReleasedResult; variables?: string[] }
  | { status: 'cancelled'; tabId: string; proxyType: ProxyKind }
  | { status: 'revision_requested'; tabId: string; proxyType: ProxyKind; explanation: string }
  | { status: 'error'; tabId: string; proxyType: 'pgsql'; error: string; sql: string; variables?: string[] }
  | { status: 'error'; tabId: string; proxyType: 'command'; error: string };

export type CommandInstruction =
  | { seq: number; type: 'run'; command: string; cwd: string }
  | { seq: number; type: 'cancelled' }
  | { seq: number; type: 'revision_requested'; explanation: string }
  | { seq: number; type: 'released' }
  | { seq: number; type: 'error'; error: string };

export type InspectKind = 'schemas' | 'tables' | 'views' | 'columns' | 'all';

export interface InspectRequest {
  profile: string;
  database: string;
  kinds: InspectKind[];
  schema?: string;
}

export interface InspectResult {
  profile: string;
  database: string;
  schema?: string;
  schemas?: string[];
  tables?: Record<string, unknown>[];
  views?: Record<string, unknown>[];
  columns?: Record<string, unknown>[];
}

export interface BridgeEnvelope<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}
