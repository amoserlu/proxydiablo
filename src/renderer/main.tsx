import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CodeMirror from '@uiw/react-codemirror';
import { MySQL, sql } from '@codemirror/lang-sql';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, MatchDecorator, ViewPlugin, WidgetType, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import { format as formatSql } from 'sql-formatter';
import {
  AlertTriangle,
  AlignLeft,
  Braces,
  Copy,
  Ellipsis,
  Eye,
  EyeOff,
  FileText,
  Filter,
  KeyRound,
  Lock,
  LockOpen,
  MessageSquareWarning,
  Play,
  Plus,
  Power,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppStateSnapshot,
  BlindLogEntry,
  BlindResponse,
  BlindRequest,
  BlindSession,
  CommandResult,
  CommandTab,
  DatabaseEngine,
  FilterRule,
  PgsqlTab,
  ProfileSummary,
  ProxyTab,
} from '../shared/types';
import { runsReadOnly } from '../shared/sqlClassifier';
import { BLIND_DURATIONS_MINUTES } from '../shared/types';
import { api } from './api';
import { NotificationToggles } from './notifications';
import { canEditRequest, canRunRequest } from '../shared/requestLifecycle';
import { VARIABLE_TOKEN_SOURCE } from '../shared/sqlVariables';
import './styles.css';

function App() {
  const [state, setState] = useState<AppStateSnapshot>({
    tabs: [],
    filters: [],
    profiles: [],
    attentionSeq: 0,
    blindSession: null,
    blindRequest: null,
    blindLog: [],
    variables: {},
  });
  const [showFilters, setShowFilters] = useState(false);
  const [showBlind, setShowBlind] = useState(false);
  const [showVariableValues, setShowVariableValues] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [attentionTabId, setAttentionTabId] = useState<string>();
  const [formattedTabs, setFormattedTabs] = useState<Set<string>>(() => new Set());
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [stopError, setStopError] = useState<string>();
  const stopEvents = useRef<() => void>(undefined);

  useEffect(() => {
    void api.getState().then(setState);
    const unsubscribe = api.onState(setState);
    stopEvents.current = unsubscribe;
    return unsubscribe;
  }, []);

  async function stopServer() {
    setStopError(undefined);
    try {
      await api.shutdown();
      stopEvents.current?.();
      setConfirmStop(false);
      setStopped(true);
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    }
  }

  const active = useMemo(
    () => state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0],
    [state.activeTabId, state.tabs],
  );

  // The agent's request for blind mode opens the panel, where the human confirms or declines it.
  const blindRequestId = state.blindRequest?.id;
  useEffect(() => {
    if (blindRequestId) setShowBlind(true);
  }, [blindRequestId]);

  useEffect(() => {
    if (!state.attentionSeq || !state.attentionTabId) return;
    setAttentionTabId(state.attentionTabId);
    const timer = window.setTimeout(() => setAttentionTabId(undefined), 1400);
    return () => window.clearTimeout(timer);
  }, [state.attentionSeq, state.attentionTabId]);

  useEffect(() => {
    for (const tab of state.tabs) {
      if (tab.proxyType !== 'pgsql' || tab.source !== 'codex' || formattedTabs.has(tab.id)) continue;
      const formatted = formatSqlForEditor(tab.sql, tab.engine);
      setFormattedTabs((current) => new Set(current).add(tab.id));
      if (formatted !== tab.sql) void api.updatePgsql(tab.id, formatted);
      break;
    }
  }, [formattedTabs, state.tabs]);

  if (stopped) {
    return (
      <div className="stopped-state">
        <Power size={28} />
        <h1>Proxy Diablo is stopped</h1>
        <p>It starts again with the next agent request or <code>proxydiablo ui</code>. Reload this page once it is running.</p>
      </div>
    );
  }

  const waitingRequests = state.tabs.filter((tab) => tab.source === 'codex'
    && !['released', 'cancelled', 'revision_requested', 'error_sent'].includes(tab.status)).length;

  return (
    <div className={`app-shell ${attentionTabId ? 'attention' : ''}`}>
      <header className="app-header">
        <div className="brand"><span />proxydiablo</div>
        <button className="primary-action" onClick={() => void api.newPgsqlTab()}>
          <Plus size={16} /> New SQL tab
        </button>
        <button
          className={`blind-toggle ${state.blindSession ? 'on' : ''} ${state.blindRequest ? 'requested' : ''}`}
          title="Blind mode: unreviewed reads that return only a row count"
          onClick={() => setShowBlind(true)}
        >
          <EyeOff size={16} /> {state.blindSession
            ? `Blind mode · on${state.blindSession.enabledBy === 'cli' ? ' (agent)' : ''}`
            : state.blindRequest ? 'Blind mode · agent asks' : 'Blind mode'}
        </button>
        <NotificationToggles state={state} />
        <button className="header-icon" title="Stop the Proxy Diablo server" onClick={() => setConfirmStop(true)}>
          <Power size={17} />
        </button>
      </header>
      {confirmStop && (
        <div className="modal-backdrop">
          <div className="warning-modal" role="alertdialog" aria-modal="true" aria-labelledby="stop-title">
            <div className="warning-icon"><Power size={22} /></div>
            <div>
              <small>Stop server</small>
              <h2 id="stop-title">Stop Proxy Diablo?</h2>
              <p>{waitingRequests
                ? `${waitingRequests} agent request${waitingRequests === 1 ? ' is' : 's are'} still open and will be cancelled; the agents are told so. `
                : ''}It starts again with the next agent request or proxydiablo ui.</p>
              {stopError && <p className="error-text">{stopError}</p>}
            </div>
            <div className="warning-actions">
              <button onClick={() => setConfirmStop(false)}>Keep running</button>
              <button className="danger-confirm" onClick={() => void stopServer()}>Stop server</button>
            </div>
          </div>
        </div>
      )}

      <VariablesPanel
        state={state}
        showValues={showVariableValues}
        onToggleValues={() => setShowVariableValues((value) => !value)}
      />

      <main className="workspace">
        <div className="tab-strip">
          {state.tabs.map((tab) => (
            <button
              key={tab.id}
              className={`tab ${tab.id === active?.id ? 'active' : ''} ${tab.status} ${tab.id === attentionTabId ? 'attention-tab' : ''}`}
              onClick={() => void api.setActiveTab(tab.id)}
            >
              <span className={`proxy-badge ${tab.proxyType}`}>
                {tab.proxyType === 'pgsql' && tab.engine === 'mysql' ? 'mysql' : tab.proxyType}
              </span>
              <span className="tab-title">{tab.title}</span>
              <small>{tab.status}</small>
              <span
                className="tab-close"
                title="Close tab"
                onClick={(event) => {
                  event.stopPropagation();
                  void api.closeTab(tab.id);
                }}
              >
                <X size={13} />
              </span>
            </button>
          ))}
        </div>

        {active?.proxyType === 'pgsql' ? (
          <PgsqlPane
            key={active.id}
            tab={active}
            profiles={state.profiles}
            filters={state.filters}
            variableValues={state.variables ?? {}}
            showVariableValues={showVariableValues}
            showRaw={showRaw}
            onToggleRaw={() => setShowRaw((value) => !value)}
            onOpenFilters={() => setShowFilters(true)}
          />
        ) : active?.proxyType === 'command' ? (
          <CommandPane key={active.id} tab={active} />
        ) : (
          <div className="empty-state">No requests. Create a SQL tab or submit a command from Codex.</div>
        )}
      </main>

      {showFilters && <FilterManager filters={state.filters} onClose={() => setShowFilters(false)} />}
      {showBlind && (
        <BlindManager
          profiles={state.profiles}
          session={state.blindSession}
          pendingRequest={state.blindRequest}
          log={state.blindLog}
          onClose={() => setShowBlind(false)}
        />
      )}
    </div>
  );
}

interface CommonActionState {
  confirmationStep?: 1 | 2;
  showRevision?: boolean;
  showRelease?: boolean;
  showSendError?: boolean;
  actionError?: string;
}

function useCommonActions(tab: ProxyTab) {
  const [state, setState] = useState<CommonActionState>({});
  const requiresDouble = tab.classification === 'write'
    || (tab.proxyType === 'pgsql' && (tab.detectedClassification !== 'read' || !runsReadOnly(tab)));
  const canRun = canRunRequest(tab);
  const canCancel = !['released', 'cancelled', 'revision_requested', 'error_sent'].includes(tab.status);
  const canRelease = tab.status === 'executed' && Boolean(tab.result);
  const canSendError = tab.status === 'error' && Boolean(tab.error);

  async function perform(action: () => Promise<unknown>) {
    setState((current) => ({ ...current, actionError: undefined }));
    try {
      await action();
    } catch (error) {
      setState((current) => ({ ...current, actionError: error instanceof Error ? error.message : String(error) }));
    }
  }

  return {
    state,
    requiresDouble,
    canRun,
    canCancel,
    canRelease,
    canSendError,
    openRun: () => requiresDouble
      ? setState((current) => ({ ...current, confirmationStep: 1 }))
      : void perform(() => api.run(tab.id, false)),
    continueRun: () => setState((current) => ({ ...current, confirmationStep: 2 })),
    confirmRun: () => {
      setState((current) => ({ ...current, confirmationStep: undefined }));
      void perform(() => api.run(tab.id, true));
    },
    closeRun: () => setState((current) => ({ ...current, confirmationStep: undefined })),
    cancel: () => void perform(() => api.cancel(tab.id)),
    openRevision: () => setState((current) => ({ ...current, showRevision: true })),
    closeRevision: () => setState((current) => ({ ...current, showRevision: false })),
    revise: (explanation: string) => {
      setState((current) => ({ ...current, showRevision: false }));
      void perform(() => api.revise(tab.id, explanation));
    },
    openRelease: () => setState((current) => ({ ...current, showRelease: true })),
    closeRelease: () => setState((current) => ({ ...current, showRelease: false })),
    confirmRelease: () => {
      setState((current) => ({ ...current, showRelease: false }));
      void perform(() => api.release(tab.id));
    },
    openSendError: () => setState((current) => ({ ...current, showSendError: true })),
    closeSendError: () => setState((current) => ({ ...current, showSendError: false })),
    confirmSendError: () => {
      setState((current) => ({ ...current, showSendError: false }));
      void perform(() => api.sendError(tab.id));
    },
  };
}

function CommonToolbar({
  tab,
  actions,
  runDisabled,
  children,
}: {
  tab: ProxyTab;
  actions: ReturnType<typeof useCommonActions>;
  runDisabled?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <>
      <div className="toolbar">
        <button
          className="danger-run"
          disabled={!actions.canRun || runDisabled}
          onClick={actions.openRun}
        >
          <Play size={16} /> {tab.status === 'executed' || tab.status === 'released' ? 'Executed' : 'Run'}
        </button>
        <button disabled={!actions.canCancel} onClick={actions.cancel}>
          <Square size={16} /> Cancel
        </button>
        <button disabled={!actions.canCancel} onClick={actions.openRevision}>
          <MessageSquareWarning size={16} /> Cancel with explanation
        </button>
        <button disabled={!actions.canRelease} onClick={actions.openRelease}>
          <Send size={16} /> Send output
        </button>
        <button
          disabled={!actions.canSendError}
          title={tab.proxyType === 'pgsql' ? 'Send the error and the exact SQL to the requester' : 'Send the error message to the requester'}
          onClick={actions.openSendError}
        >
          <AlertTriangle size={16} /> {tab.proxyType === 'pgsql' ? 'Send error + SQL' : 'Send error'}
        </button>
        {children}
      </div>
      {(tab.status === 'executed' || tab.status === 'error') && (
        <p className="request-lifecycle-note">This request cannot run again. Review and send {tab.status === 'error' ? 'the error' : 'the output'}, or submit a new request for another execution.</p>
      )}
      {actions.state.actionError && <div className="action-error">{actions.state.actionError}</div>}
      {actions.state.confirmationStep && (
        <WriteConfirmationModal
          step={actions.state.confirmationStep}
          proxyType={tab.proxyType}
          onCancel={actions.closeRun}
          onContinue={actions.continueRun}
          onConfirm={actions.confirmRun}
        />
      )}
      {actions.state.showRevision && (
        <RevisionModal onCancel={actions.closeRevision} onConfirm={actions.revise} />
      )}
      {actions.state.showRelease && (
        <ReleaseConfirmationModal onCancel={actions.closeRelease} onConfirm={actions.confirmRelease} />
      )}
      {actions.state.showSendError && (
        <ReleaseConfirmationModal
          kind="error"
          detail={tab.proxyType === 'pgsql' ? `SQL:\n${tab.sql}\n\nError:\n${tab.error}` : tab.error}
          onCancel={actions.closeSendError}
          onConfirm={actions.confirmSendError}
        />
      )}
    </>
  );
}

function ClassificationControl({ tab }: { tab: ProxyTab }) {
  const parserForcesWrite = tab.proxyType === 'pgsql' && tab.detectedClassification !== 'read';
  return (
    <label className="classification-control">
      Declared type
      <select
        value={tab.classification}
        disabled={!canEditRequest(tab)}
        onChange={(event) => void api.updateClassification(tab.id, event.target.value as 'read' | 'write')}
      >
        <option value="read">Read · one confirmation</option>
        <option value="write">Write · two confirmations</option>
      </select>
      {parserForcesWrite && <small>SQL parser requires write safeguards</small>}
    </label>
  );
}

function ReadOnlyControl({ tab }: { tab: PgsqlTab }) {
  const [step, setStep] = useState<1 | 2>();
  const [error, setError] = useState<string>();
  const readOnly = runsReadOnly(tab);
  // A request runs once, so the switch is only open while the request can still be edited.
  const locked = !canEditRequest(tab);
  async function change(next: boolean, confirmed: boolean) {
    setError(undefined);
    try {
      await api.setReadOnly(tab.id, next, confirmed);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }
  return (
    <>
      <div className="read-only-control">
        <span>
          Transaction · <em className={error ? 'error-text' : ''}>{error ?? (tab.readOnlyOverride === undefined ? 'automatic' : 'set by you')}</em>
        </span>
        <button
          className={readOnly ? 'read-only-on' : 'read-only-off'}
          disabled={locked}
          title={readOnly
            ? 'Runs in a read-only transaction. Click to let this SQL write (asks twice).'
            : 'Runs without a read-only transaction and can change data. Click to make it read-only.'}
          onClick={() => (readOnly ? setStep(1) : void change(true, false))}
        >
          {readOnly ? <Lock size={15} /> : <LockOpen size={15} />} {readOnly ? 'Read-only' : 'Can write'}
        </button>
      </div>
      {step && (
        <div className="modal-backdrop">
          <div className="warning-modal" role="alertdialog" aria-modal="true" aria-labelledby="read-only-title">
            <div className="warning-icon"><AlertTriangle size={22} /></div>
            <div>
              <small>Confirmation {step} of 2</small>
              <h2 id="read-only-title">{step === 2 ? 'Final confirmation' : 'Turn off read-only?'}</h2>
              <p>{step === 2
                ? 'Allow this SQL to change data when it runs? Editing the SQL resets this to automatic.'
                : 'The SQL will run without a read-only transaction, so it can change data. Running it will also need the two write confirmations.'}</p>
            </div>
            <div className="warning-actions">
              <button onClick={() => setStep(undefined)}>Keep read-only</button>
              <button
                className="danger-confirm"
                onClick={() => {
                  if (step === 1) setStep(2);
                  else {
                    setStep(undefined);
                    void change(false, true);
                  }
                }}
              >{step === 2 ? 'Turn off read-only' : 'I understand'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Description({ tab }: { tab: ProxyTab }) {
  const [visible, setVisible] = useState(true);
  if (!tab.description) return null;
  return visible ? (
    <div className="request-description">
      <div>
        <strong>What this request does</strong>
        <button onClick={() => setVisible(false)}><X size={14} /> Hide</button>
      </div>
      <p>{tab.description}</p>
    </div>
  ) : (
    <button className="show-description" onClick={() => setVisible(true)}><FileText size={16} /> Show description</button>
  );
}

function PgsqlPane({
  tab,
  profiles,
  filters,
  variableValues,
  showVariableValues,
  showRaw,
  onToggleRaw,
  onOpenFilters,
}: {
  tab: PgsqlTab;
  profiles: AppStateSnapshot['profiles'];
  filters: FilterRule[];
  variableValues: Record<string, string>;
  showVariableValues: boolean;
  showRaw: boolean;
  onToggleRaw(): void;
  onOpenFilters(): void;
}) {
  const actions = useCommonActions(tab);
  const [editorHeight, setEditorHeight] = useResizableEditor('proxydiablo:pgsql-editor-height', 230);
  const visible = showRaw && tab.result ? tab.result : tab.filtered;
  const filteredColumns = new Set(tab.filtered?.filteredColumns ?? []);
  const filterExemptColumns = new Set((tab.filterExemptColumns ?? []).map((column) => column.toLowerCase()));
  const connectionMissing = !tab.profile.trim() || !tab.database.trim() || !tab.sql.trim();
  const currentProfileExists = profiles.some((profile) => (profile.selector ?? profile.name) === tab.profile);
  const missingVariables = (tab.variables ?? []).filter((name) => variableValues[name] === undefined);
  const revealValues = showVariableValues && Boolean(tab.variables?.length);
  const variableExtension = useMemo(
    () => sqlVariableHighlighter(variableValues, revealValues),
    [variableValues, revealValues],
  );

  return (
    <section className="query-pane">
      <div className="query-meta pgsql-meta">
        <label>
          Profile
          <select
            value={tab.profile}
            disabled={!canEditRequest(tab)}
            onChange={(event) => {
              const profile = profiles.find((item) => (item.selector ?? item.name) === event.target.value);
              const fallbackDatabase = profile?.engine === 'mysql' ? '' : 'postgres';
              void api.updateConnection(tab.id, event.target.value, tab.database || profile?.maintenanceDb || fallbackDatabase);
            }}
          >
            <option value="">Select profile or environment</option>
            {tab.profile && !currentProfileExists && <option value={tab.profile}>{tab.profile}</option>}
            {profiles.map((profile) => (
              <option key={profile.selector ?? profile.id} value={profile.selector ?? profile.name}>
                {profile.name}{profile.username ? ` · ${profile.username}` : ''}{profile.host ? ` @ ${profile.host}` : ''}
                {profile.engine === 'mysql' ? ' · MySQL' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          Database
          <input
            value={tab.database}
            disabled={!canEditRequest(tab)}
            placeholder="database"
            onChange={(event) => void api.updateConnection(tab.id, tab.profile, event.target.value)}
          />
        </label>
        <ClassificationControl tab={tab} />
        <ReadOnlyControl tab={tab} />
      </div>

      {tab.passwordRequiredFor && <PasswordPrompt tab={tab} />}

      <CommonToolbar tab={tab} actions={actions} runDisabled={connectionMissing || missingVariables.length > 0 || Boolean(tab.variableError)}>
        <button disabled={!canEditRequest(tab)} onClick={() => void api.updatePgsql(tab.id, formatSqlForEditor(tab.sql, tab.engine))}>
          <AlignLeft size={16} /> Format SQL
        </button>
        <button disabled={!tab.result} onClick={onToggleRaw}>
          {showRaw ? <EyeOff size={16} /> : <Eye size={16} />} {showRaw ? 'Show filtered' : 'Show unfiltered'}
        </button>
        <button className="toolbar-last" onClick={onOpenFilters}>
          <Filter size={16} /> Filters ({filters.filter((rule) => rule.enabled).length})
        </button>
      </CommonToolbar>

      <Description tab={tab} />
      <VariableNote tab={tab} missing={missingVariables} />
      <Editor
        label={revealValues ? 'SQL · showing variable values (read-only)' : 'SQL'}
        readOnly={!canEditRequest(tab) || revealValues}
        value={tab.sql}
        height={editorHeight}
        extensions={[sql(tab.engine === 'mysql' ? { dialect: MySQL } : undefined), variableExtension]}
        onChange={(value) => void api.updatePgsql(tab.id, value)}
      />
      <GridResizer height={editorHeight} onResize={setEditorHeight} label="Resize SQL editor and result grid" />
      <PgsqlStatus tab={tab} actionError={actions.state.actionError} />
      <ResultGrid
        tabId={tab.id}
        result={visible}
        filteredColumns={filteredColumns}
        filterExemptColumns={filterExemptColumns}
        variableColumns={new Set(tab.variableColumns ?? [])}
      />
    </section>
  );
}

/** Session variables: the reviewer types each value once and every request that names it reuses it. */
function VariablesPanel({ state, showValues, onToggleValues }: { state: AppStateSnapshot; showValues: boolean; onToggleValues(): void }) {
  const values = state.variables ?? {};
  const pending = new Set<string>();
  for (const tab of state.tabs) {
    if (tab.proxyType !== 'pgsql' || !canEditRequest(tab)) continue;
    for (const name of tab.variables ?? []) if (values[name] === undefined) pending.add(name);
  }
  // A blind query waits for values too: its rejection names them, so they show here as pending.
  const recentBlind = Date.now() - 30 * 60_000;
  for (const entry of state.blindLog ?? []) {
    if (Date.parse(entry.at) < recentBlind || entry.response.status !== 'blind_rejected') continue;
    for (const name of entry.response.variables ?? []) if (values[name] === undefined) pending.add(name);
  }
  const referenced = new Set(state.tabs.flatMap((tab) => tab.proxyType === 'pgsql' ? tab.variables ?? [] : []));
  const names = [...new Set([...pending, ...Object.keys(values).sort(), ...[...referenced].sort()])];

  return (
    <section className={`variables-panel ${pending.size ? 'has-pending' : ''}`} aria-label="Query variables">
      <header>
        <strong><KeyRound size={15} /> Variables</strong>
        <span className="variables-summary">
          {names.length === 0
            ? 'Requests can use {{name}} in SQL. You fill each value here once per session; it is bound as a parameter and never sent to the requester.'
            : pending.size ? `${pending.size} waiting for a value` : 'All values set · kept in memory for this session only'}
        </span>
        {names.length > 0 && (
          <>
            <button onClick={onToggleValues}>{showValues ? <EyeOff size={14} /> : <Eye size={14} />} {showValues ? 'Hide values' : 'Show values'}</button>
            <button disabled={!Object.keys(values).length} onClick={() => {
              if (window.confirm('Clear every variable value?')) void api.clearVariables();
            }}><Trash2 size={14} /> Clear all</button>
          </>
        )}
      </header>
      {names.length > 0 && (
        <div className="variables-list">
          {names.map((name) => (
            <VariableRow key={name} name={name} value={values[name]} pending={pending.has(name)} showValue={showValues} />
          ))}
        </div>
      )}
    </section>
  );
}

function VariableRow({ name, value, pending, showValue }: { name: string; value?: string; pending: boolean; showValue: boolean }) {
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();
  const hasValue = value !== undefined;
  const save = async () => {
    if (!draft) return;
    try {
      setError(undefined);
      await api.setVariable(name, draft);
      setDraft('');
      setEditing(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <form
      className={`variable-row ${pending ? 'pending' : ''} ${hasValue ? 'set' : ''}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <code className="variable-name">{`{{${name}}}`}</code>
      {hasValue && !editing ? (
        <>
          <span className="variable-value">{showValue ? value : '••••••'}</span>
          <button type="button" onClick={() => { setDraft(value ?? ''); setEditing(true); }}>Edit</button>
        </>
      ) : (
        <>
          <input
            autoComplete="off"
            spellCheck={false}
            type={showValue ? 'text' : 'password'}
            value={draft}
            placeholder={pending ? 'Value needed' : 'Value'}
            aria-label={`Value for ${name}`}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={!draft}>Save</button>
          {editing && <button type="button" onClick={() => { setDraft(''); setEditing(false); }}>Cancel</button>}
        </>
      )}
      <button type="button" title={`Clear ${name}`} disabled={!hasValue} onClick={() => void api.clearVariable(name)}><X size={14} /></button>
      {error && <span className="error-text">{error}</span>}
    </form>
  );
}

function VariableNote({ tab, missing }: { tab: PgsqlTab; missing: string[] }) {
  if (tab.variableError) return <div className="variable-note error">Variables: {tab.variableError}</div>;
  if (!tab.variables?.length) return null;
  const hashes = tab.variableHashes ? Object.entries(tab.variableHashes).map(([name, hash]) => `${name} ${hash}`).join(' · ') : '';
  return (
    <div className={`variable-note ${missing.length && canEditRequest(tab) ? 'missing' : ''}`}>
      {missing.length && canEditRequest(tab)
        ? <>Cannot run yet: fill <strong>{missing.join(', ')}</strong> in Variables above.</>
        : <>Uses {tab.variables.map((name) => `{{${name}}}`).join(', ')}, bound as parameters.</>}
      {hashes && <small> Ran with {hashes}.</small>}
    </div>
  );
}

class VariableValueWidget extends WidgetType {
  constructor(readonly name: string, readonly value: string) {
    super();
  }

  eq(other: VariableValueWidget): boolean {
    return other.name === this.name && other.value === this.value;
  }

  toDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'cm-sql-variable cm-sql-variable-value';
    element.title = `{{${this.name}}}`;
    element.textContent = `'${this.value}'`;
    return element;
  }
}

/** Highlights {{variables}}; with reveal on, shows their values in place (display only: the SQL keeps the variable). */
function sqlVariableHighlighter(values: Record<string, string>, reveal: boolean) {
  const decorator = new MatchDecorator({
    regexp: new RegExp(VARIABLE_TOKEN_SOURCE, 'g'),
    decoration: (match) => {
      const name = match[0].slice(2, -2);
      const value = values[name];
      if (reveal && value !== undefined) return Decoration.replace({ widget: new VariableValueWidget(name, value) });
      return Decoration.mark({
        class: value === undefined ? 'cm-sql-variable cm-sql-variable-missing' : 'cm-sql-variable',
        attributes: { title: value === undefined ? 'No value yet: fill it in Variables' : 'Value set in Variables' },
      });
    },
  });
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorator.createDeco(view);
    }
    update(update: ViewUpdate) {
      this.decorations = decorator.updateDeco(update, this.decorations);
    }
  }, { decorations: (plugin) => plugin.decorations });
}

function CommandPane({ tab }: { tab: CommandTab }) {
  const actions = useCommonActions(tab);
  const [editorHeight, setEditorHeight] = useResizableEditor('proxydiablo:command-editor-height', 190);
  const commandMissing = !tab.command.trim() || !tab.cwd.trim();

  return (
    <section className="query-pane command-pane">
      <div className="query-meta command-meta">
        <label>
          Working directory
          <input
            value={tab.cwd}
            placeholder="/absolute/path"
            disabled={!canEditRequest(tab)}
            onChange={(event) => void api.updateCommand(tab.id, tab.command, event.target.value)}
          />
        </label>
        <ClassificationControl tab={tab} />
      </div>

      <CommonToolbar tab={tab} actions={actions} runDisabled={commandMissing} />
      <Description tab={tab} />
      <Editor
        label="Command"
        readOnly={!canEditRequest(tab)}
        value={tab.command}
        height={editorHeight}
        extensions={[]}
        onChange={(value) => void api.updateCommand(tab.id, value, tab.cwd)}
      />
      <GridResizer height={editorHeight} onResize={setEditorHeight} label="Resize command editor and output" />
      <CommandStatus tab={tab} />
      <CommandOutput result={tab.result} />
    </section>
  );
}

function Editor({
  label,
  value,
  height,
  extensions,
  readOnly,
  onChange,
}: {
  label: string;
  value: string;
  height: number;
  extensions: Parameters<typeof CodeMirror>[0]['extensions'];
  readOnly: boolean;
  onChange(value: string): void;
}) {
  return (
    <div className="editor-wrap">
      <div className="editor-label">{label}</div>
      <CodeMirror
        readOnly={readOnly}
        editable={!readOnly}
        value={value}
        height={`${height}px`}
        extensions={extensions}
        theme={oneDark}
        basicSetup={{ lineNumbers: true, foldGutter: true }}
        onChange={onChange}
      />
    </div>
  );
}

function useResizableEditor(storageKey: string, initialHeight: number): [number, (height: number) => void] {
  const [height, setHeight] = useState(() => {
    const saved = Number(window.localStorage.getItem(storageKey));
    return Number.isFinite(saved) && saved >= 90 && saved <= 520 ? saved : initialHeight;
  });
  return [height, (nextHeight: number) => {
    const clamped = Math.max(90, Math.min(520, Math.round(nextHeight)));
    setHeight(clamped);
    window.localStorage.setItem(storageKey, String(clamped));
  }];
}

function GridResizer({ height, onResize, label }: { height: number; onResize(height: number): void; label: string }) {
  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    document.body.classList.add('resizing-grid');
    const move = (pointerEvent: PointerEvent) => onResize(startHeight + pointerEvent.clientY - startY);
    const stop = () => {
      document.body.classList.remove('resizing-grid');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop, { once: true });
    window.addEventListener('pointercancel', stop, { once: true });
  }

  return (
    <div
      className="grid-resizer"
      role="separator"
      aria-label={label}
      aria-orientation="horizontal"
      aria-valuemin={90}
      aria-valuemax={520}
      aria-valuenow={height}
      tabIndex={0}
      title="Drag up to give more space to output"
      onPointerDown={startResize}
      onKeyDown={(event) => {
        if (event.key === 'ArrowUp') { event.preventDefault(); onResize(height - 20); }
        else if (event.key === 'ArrowDown') { event.preventDefault(); onResize(height + 20); }
        else if (event.key === 'Home') { event.preventDefault(); onResize(90); }
        else if (event.key === 'End') { event.preventDefault(); onResize(520); }
      }}
    ><span /></div>
  );
}

function PasswordPrompt({ tab }: { tab: PgsqlTab }) {
  const [password, setPassword] = useState('');
  const submit = () => {
    if (!password) return;
    void api.providePassword(tab.id, password);
    setPassword('');
  };
  return (
    <form
      className="password-prompt"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label>
        Password for {tab.passwordRequiredFor} (kept in memory for this session)
        <input
          type="password"
          autoComplete="off"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <button type="submit" disabled={!password}>Use password</button>
    </form>
  );
}

function PgsqlStatus({ tab }: { tab: PgsqlTab; actionError?: string }) {
  return (
    <div className="status-line">
      {tab.requesterDisconnected && <span className="error-text">Requester disconnected. Execution outcome is preserved here; do not resubmit a write without checking it.</span>}
      <span className={`status-pill ${tab.status}`}><i />{tab.status}</span>
      <span className="kind-label">
        {tab.engine === 'mysql' ? 'MYSQL' : 'PGSQL'} · declared {tab.classification} · detected {tab.detectedClassification}
        {' · '}{runsReadOnly(tab) ? 'read-only' : 'can write'}
      </span>
      {tab.result && <span>{tab.result.rowCount} rows · {tab.result.durationMs} ms</span>}
      {tab.error && <span className="error-text">{tab.error}</span>}
    </div>
  );
}

function CommandStatus({ tab }: { tab: CommandTab }) {
  return (
    <div className="status-line">
      <span className={`status-pill ${tab.status}`}><i />{tab.status}</span>
      <span className="kind-label">COMMAND · declared {tab.classification}</span>
      {tab.result && (
        <>
          <span>exit {tab.result.exitCode ?? tab.result.signal ?? 'unknown'}</span>
          <span>{tab.result.durationMs} ms</span>
          <span>{tab.result.outputKind}</span>
        </>
      )}
      {tab.error && <span className="error-text">{tab.error}</span>}
    </div>
  );
}

function CommandOutput({ result }: { result?: CommandResult }) {
  if (!result) return <div className="empty-output">No output. Run the command to inspect it locally.</div>;
  let parsed: unknown;
  if (result.outputKind === 'json' && result.stdout.trim()) {
    try { parsed = JSON.parse(result.stdout); } catch { parsed = undefined; }
  }
  return (
    <div className="command-output">
      <section>
        <header><Braces size={15} /> stdout {result.stdoutTruncated && <em>truncated</em>}</header>
        {parsed !== undefined ? <JsonValue value={parsed} name="root" depth={0} /> : <pre>{result.stdout || '(empty)'}</pre>}
      </section>
      <section className="stderr-output">
        <header><AlertTriangle size={15} /> stderr {result.stderrTruncated && <em>truncated</em>}</header>
        <pre>{result.stderr || '(empty)'}</pre>
      </section>
    </div>
  );
}

function JsonValue({ value, name, depth }: { value: unknown; name: string; depth: number }) {
  if (value !== null && typeof value === 'object') {
    const entries = Array.isArray(value)
      ? value.map((item, index) => [String(index), item] as const)
      : Object.entries(value as Record<string, unknown>);
    return (
      <details className="json-node" open={depth < 2}>
        <summary>{name} <span>{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</span></summary>
        <div className="json-children">
          {entries.map(([key, item]) => <JsonValue key={key} name={key} value={item} depth={depth + 1} />)}
        </div>
      </details>
    );
  }
  return <div className="json-leaf"><strong>{name}:</strong> <code>{JSON.stringify(value)}</code></div>;
}

function ResultGrid({
  tabId,
  result,
  filteredColumns,
  filterExemptColumns,
  variableColumns,
}: {
  tabId: string;
  result?: { columns: { name: string }[]; rows: Record<string, unknown>[] };
  filteredColumns: Set<string>;
  filterExemptColumns: Set<string>;
  variableColumns: Set<string>;
}) {
  const [selection, setSelection] = useState<CellSelection>();
  const [isSelecting, setIsSelecting] = useState(false);
  const [viewing, setViewing] = useState<{ column: string; row: number; value: unknown }>();
  const [overflowing, setOverflowing] = useState<Set<string>>(() => new Set());
  const tableRef = useRef<HTMLTableElement>(null);

  // Cells only get a "…" button when their text is cut off or hides line breaks.
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!table) return;
    const measure = () => {
      const next = new Set<string>();
      table.querySelectorAll<HTMLElement>('.cell-text').forEach((element) => {
        if (element.dataset.multiline === 'true' || element.scrollWidth > element.clientWidth + 1) next.add(element.dataset.cell ?? '');
      });
      setOverflowing((current) => current.size === next.size && [...next].every((key) => current.has(key)) ? current : next);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [result]);

  if (!result) return <div className="empty-output">No output. Run a query to see results.</div>;

  const visibleRows = result.rows.slice(0, 1000);
  const currentResult = result;
  const selectedCount = selection ? selectedCellCount(selection) : 0;
  async function copySelection() {
    if (!selection || selectedCount === 0) return;
    await copyText(selectionToTsv(currentResult, visibleRows, selection));
  }

  return (
    <>
      {viewing && <CellViewer {...viewing} onClose={() => setViewing(undefined)} />}
      <div
        className={`grid-wrap ${selectedCount > 0 ? 'has-selection' : ''}`}
        tabIndex={0}
        onMouseUp={() => setIsSelecting(false)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && selection) {
            event.preventDefault();
            void copySelection();
          }
          if (event.key === 'Escape') { setSelection(undefined); setIsSelecting(false); }
        }}
      >
        {selectedCount > 0 && (
          <div className="grid-selection-bar">
            <span>{selectedCount} selected</span>
            <button onClick={() => void copySelection()}><Copy size={14} /> Copy selected</button>
            <button onClick={() => setSelection(undefined)}><X size={14} /> Clear</button>
          </div>
        )}
        <table className="result-grid" ref={tableRef}>
          <thead>
            <tr>
              <th>#</th>
              {result.columns.map((column) => {
                const hidden = filteredColumns.has(column.name);
                return (
                  <th
                    key={column.name}
                    className={[columnClass(column.name, filteredColumns, filterExemptColumns), variableColumns.has(column.name) ? 'variable-column' : ''].filter(Boolean).join(' ')}
                    title={variableColumns.has(column.name) ? 'Holds a variable value: hidden automatically. Showing it sends the value to the requester.' : undefined}
                  >
                    <div className="column-head">
                      <span>{variableColumns.has(column.name) && <KeyRound size={12} />} {column.name}</span>
                      <div className="column-actions">
                        <button
                          title={filteredColumns.has(column.name) ? 'Toggle global exact filter off' : 'Add global exact filter'}
                          onClick={() => void api.quickFilter(column.name)}
                        ><Filter size={13} /></button>
                        <button
                          className={hidden ? 'column-hidden-active' : ''}
                          title={hidden ? 'Hidden from the output: show this column in this tab' : 'Sent in the output: hide this column in this tab'}
                          onClick={() => void api.toggleTabColumnFilter(tabId, column.name)}
                        >{hidden ? <EyeOff size={13} /> : <Eye size={13} />}</button>
                      </div>
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td className="row-num">{rowIndex + 1}</td>
                {result.columns.map((column, columnIndex) => {
                  const selected = isCellSelected(selection, rowIndex, columnIndex);
                  const value = row[column.name];
                  const cellKey = `${rowIndex}:${columnIndex}`;
                  return (
                    <td
                      key={column.name}
                      className={[
                        columnClass(column.name, filteredColumns, filterExemptColumns),
                        variableColumns.has(column.name) ? 'variable-column' : '',
                        selected ? 'selected-cell' : '',
                      ].filter(Boolean).join(' ')}
                      onMouseDown={(event) => {
                        if (event.button !== 0) return;
                        event.preventDefault();
                        setIsSelecting(true);
                        setSelection({ anchor: { row: rowIndex, column: columnIndex }, focus: { row: rowIndex, column: columnIndex } });
                      }}
                      onMouseEnter={() => {
                        if (!isSelecting) return;
                        setSelection((current) => current
                          ? { ...current, focus: { row: rowIndex, column: columnIndex } }
                          : { anchor: { row: rowIndex, column: columnIndex }, focus: { row: rowIndex, column: columnIndex } });
                      }}
                    >
                      <div className="cell">
                        <span
                          className="cell-text"
                          data-cell={cellKey}
                          data-multiline={typeof value === 'string' && value.includes('\n') ? 'true' : undefined}
                        >{formatCell(value)}</span>
                        {overflowing.has(cellKey) && (
                          <button
                            className="cell-more"
                            title="Show the full value"
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={() => setViewing({ column: column.name, row: rowIndex, value })}
                          ><Ellipsis size={14} /></button>
                        )}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Hidden columns are red; columns a rule would hide but this tab shows are highlighted as exempt. */
function columnClass(name: string, filteredColumns: Set<string>, filterExemptColumns: Set<string>): string {
  if (filteredColumns.has(name)) return 'filtered-column';
  return filterExemptColumns.has(name.toLowerCase()) ? 'exempt-column' : '';
}

function CellViewer({ column, row, value, onClose }: { column: string; row: number; value: unknown; onClose(): void }) {
  const text = cellDetailText(value);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => dialogRef.current?.focus(), []);
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="cell-viewer" role="dialog" aria-modal="true" aria-labelledby="cell-viewer-title" tabIndex={-1} ref={dialogRef}>
        <header>
          <h2 id="cell-viewer-title">{column} <small>row {row + 1} · {text.length} characters</small></h2>
          <div>
            <button onClick={() => void copyText(text)}><Copy size={15} /> Copy</button>
            <button onClick={onClose}><X size={15} /> Close</button>
          </div>
        </header>
        <pre>{text || '(empty)'}</pre>
      </div>
    </div>
  );
}

/** Full text for the cell viewer; JSON values and JSON-looking strings are pretty-printed. */
function cellDetailText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  const text = String(value);
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }
  return text;
}

interface CellCoord { row: number; column: number }
interface CellSelection { anchor: CellCoord; focus: CellCoord }

function selectedCellCount(selection: CellSelection): number {
  return (Math.abs(selection.focus.row - selection.anchor.row) + 1)
    * (Math.abs(selection.focus.column - selection.anchor.column) + 1);
}

function selectionBounds(selection: CellSelection) {
  return {
    startRow: Math.min(selection.anchor.row, selection.focus.row),
    endRow: Math.max(selection.anchor.row, selection.focus.row),
    startColumn: Math.min(selection.anchor.column, selection.focus.column),
    endColumn: Math.max(selection.anchor.column, selection.focus.column),
  };
}

function isCellSelected(selection: CellSelection | undefined, row: number, column: number): boolean {
  if (!selection) return false;
  const bounds = selectionBounds(selection);
  return row >= bounds.startRow && row <= bounds.endRow && column >= bounds.startColumn && column <= bounds.endColumn;
}

function selectionToTsv(
  result: { columns: { name: string }[]; rows: Record<string, unknown>[] },
  rows: Record<string, unknown>[],
  selection: CellSelection,
): string {
  const bounds = selectionBounds(selection);
  const lines: string[] = [];
  for (let rowIndex = bounds.startRow; rowIndex <= bounds.endRow; rowIndex += 1) {
    const values: string[] = [];
    for (let columnIndex = bounds.startColumn; columnIndex <= bounds.endColumn; columnIndex += 1) {
      values.push(escapeTsv(formatCell(rows[rowIndex]?.[result.columns[columnIndex].name])));
    }
    lines.push(values.join('\t'));
  }
  return lines.join('\n');
}

function escapeTsv(value: string): string {
  return value.replace(/\t/g, ' ').replace(/\r?\n/g, ' ');
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
  }
}

function WriteConfirmationModal({
  step,
  proxyType,
  onCancel,
  onContinue,
  onConfirm,
}: {
  step: 1 | 2;
  proxyType: ProxyTab['proxyType'];
  onCancel(): void;
  onContinue(): void;
  onConfirm(): void;
}) {
  const finalStep = step === 2;
  return (
    <div className="modal-backdrop">
      <div className="warning-modal" role="alertdialog" aria-modal="true" aria-labelledby="write-warning-title">
        <div className="warning-icon"><AlertTriangle size={22} /></div>
        <div>
          <small>Confirmation {step} of 2</small>
          <h2 id="write-warning-title">{finalStep ? 'Final confirmation' : 'Write action detected'}</h2>
          <p>{finalStep
            ? `This ${proxyType} request can modify state. Confirm that you want to run it now.`
            : 'The declared action or the SQL parser says this may write. It requires two explicit confirmations.'}</p>
        </div>
        <div className="warning-actions">
          <button onClick={onCancel}>Go back</button>
          <button className="danger-confirm" onClick={finalStep ? onConfirm : onContinue}>
            {finalStep ? 'Run write action' : 'I understand'}
          </button>
        </div>
      </div>
    </div>
  );
}

function RevisionModal({ onCancel, onConfirm }: { onCancel(): void; onConfirm(explanation: string): void }) {
  const [explanation, setExplanation] = useState('');
  return (
    <div className="modal-backdrop">
      <div className="feedback-modal" role="dialog" aria-modal="true" aria-labelledby="revision-title">
        <h2 id="revision-title">Cancel with explanation</h2>
        <p>Tell Codex what it should change. The current request will stop and your explanation will be returned.</p>
        <textarea
          autoFocus
          value={explanation}
          placeholder="For example: reformulate it so the email field is not returned."
          onChange={(event) => setExplanation(event.target.value)}
        />
        <div className="warning-actions">
          <button onClick={onCancel}>Go back</button>
          <button className="danger-confirm" disabled={!explanation.trim()} onClick={() => onConfirm(explanation)}>
            Cancel and send explanation
          </button>
        </div>
      </div>
    </div>
  );
}

function ReleaseConfirmationModal({
  kind = 'output',
  detail,
  onCancel,
  onConfirm,
}: {
  kind?: 'output' | 'error';
  detail?: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  const error = kind === 'error';
  return (
    <div className="modal-backdrop">
      <div className="warning-modal" role="alertdialog" aria-modal="true" aria-labelledby="release-title">
        <div className="warning-icon"><AlertTriangle size={22} /></div>
        <div>
          <small>Sensitive-data check</small>
          <h2 id="release-title">{error ? 'Is this error report free of sensitive data?' : 'Are you sure there is no sensitive data?'}</h2>
          <p>{error
            ? 'Errors and SQL are not filtered and can contain sensitive values. Review the exact content below before sending:'
            : 'Only send the output after inspecting it. Command output is never filtered automatically.'}</p>
          {detail && <pre className="modal-detail">{detail}</pre>}
        </div>
        <div className="warning-actions">
          <button onClick={onCancel}>{error ? 'Review error' : 'Review output'}</button>
          <button className="danger-confirm" onClick={onConfirm}>{error ? 'I confirm — send error report' : 'I confirm — send output'}</button>
        </div>
      </div>
    </div>
  );
}

function FilterManager({ filters, onClose }: { filters: FilterRule[]; onClose(): void }) {
  const [draft, setDraft] = useState<FilterRule[]>(filters);
  function update(id: string, patch: Partial<FilterRule>) {
    setDraft((rules) => rules.map((rule) => rule.id === id ? { ...rule, ...patch } : rule));
  }
  function addRule() {
    setDraft((rules) => [...rules, {
      id: `rule:${Date.now()}`,
      pattern: '*new*',
      mode: 'glob',
      enabled: true,
      createdAt: new Date().toISOString(),
    }]);
  }
  async function save() { await api.saveFilters(draft); onClose(); }
  return (
    <div className="modal-backdrop">
      <div className="filter-modal">
        <header><h2>SQL filter rules</h2><button onClick={onClose}>Close</button></header>
        <div className="filter-actions">
          <button onClick={addRule}><Plus size={16} /> Add rule</button>
          <button className="primary-action" onClick={() => void save()}>Save and reapply</button>
        </div>
        <div className="rules-list">
          {draft.map((rule) => (
            <div key={rule.id} className="rule-row">
              <input type="checkbox" checked={rule.enabled} onChange={(event) => update(rule.id, { enabled: event.target.checked })} />
              <select value={rule.mode} onChange={(event) => update(rule.id, { mode: event.target.value as FilterRule['mode'] })}>
                <option value="glob">glob</option><option value="exact">exact</option>
              </select>
              <input value={rule.pattern} onChange={(event) => update(rule.id, { pattern: event.target.value })} />
              <button onClick={() => setDraft((rules) => rules.filter((item) => item.id !== rule.id))}><Trash2 size={15} /></button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function BlindManager({
  profiles,
  session,
  pendingRequest,
  log,
  onClose,
}: {
  profiles: ProfileSummary[];
  session: BlindSession | null;
  pendingRequest: BlindRequest | null;
  log: BlindLogEntry[];
  onClose(): void;
}) {
  const [minutes, setMinutes] = useState<number>(BLIND_DURATIONS_MINUTES[1]);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  async function act(action: () => Promise<unknown>) {
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="filter-modal blind-modal">
        <header><h2>Blind mode</h2><button onClick={onClose}>Close</button></header>
        <p className="blind-explainer">
          While blind mode is on, the agent can run single read-only queries on every profile and database without your review.
          It receives only the number of rows, or an error code. Row values and error messages never leave Proxy Diablo.
          The agent can ask for it with <code>proxydiablo blind on</code> when you ask it to work in blind mode; it opens only once you confirm here.
          If you disable it, the agent cannot ask again until you enable it yourself.
          Use it only with an agent you trust not to infer data on purpose from row counts.
        </p>
        {pendingRequest && (
          <div className="blind-request" role="alert">
            <span className="blind-dot" />
            <strong>
              The agent asks to switch blind mode on for {pendingRequest.minutes} minutes, on every profile and database,
              production included.
            </strong>
            <button className="primary-action" onClick={() => void act(() => api.confirmBlindRequest(pendingRequest.id))}>
              Confirm {pendingRequest.minutes} min
            </button>
            <button onClick={() => void act(() => api.declineBlindRequest(pendingRequest.id))}>Decline</button>
          </div>
        )}
        <div className="blind-enable">
          <select value={minutes} onChange={(event) => setMinutes(Number(event.target.value))}>
            {BLIND_DURATIONS_MINUTES.map((value) => <option key={value} value={value}>{value} min</option>)}
          </select>
          <button className="primary-action" onClick={() => void act(() => api.enableBlind(minutes))}>
            {session ? 'Restart' : 'Enable'}
          </button>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="blind-sessions">
          {!session && <div className="blind-empty">Blind mode is off.</div>}
          {session && (
            <div className="blind-session">
              <span className="blind-dot" />
              <strong>On for every profile</strong>
              <span>{session.enabledBy === 'cli' ? 'requested by the agent, confirmed by you' : 'enabled by you'}</span>
              <span>{formatRemaining(Date.parse(session.expiresAt) - now)} left</span>
              <button onClick={() => void act(() => api.disableBlind())}><Square size={14} /> Disable</button>
            </div>
          )}
        </div>
        <div className="blind-log">
          {log.length === 0 && <div className="blind-empty">No blind queries yet.</div>}
          {log.map((entry) => (
            <div key={entry.id} className="blind-log-entry">
              <div className="blind-log-head">
                <span>{new Date(entry.at).toLocaleTimeString()}</span>
                <span>{profileLabel(entry.profile, profiles)} / {entry.database}</span>
                <span className={`blind-outcome ${entry.response.status}`}>{describeBlindResponse(entry.response)}</span>
              </div>
              <div className="request-description blind-log-description">
                <div><strong>What this request does</strong></div>
                <p>{entry.description}</p>
              </div>
              <pre>{entry.sql}</pre>
              {entry.variableHashes && (
                <small className="blind-log-hashes">
                  Ran with {Object.entries(entry.variableHashes).map(([name, hash]) => `${name} ${hash}`).join(' · ')}
                </small>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function profileLabel(selector: string, profiles: ProfileSummary[]): string {
  return profiles.find((item) => (item.selector ?? item.name) === selector)?.name ?? selector;
}

function formatRemaining(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function describeBlindResponse(response: BlindResponse): string {
  if (response.status === 'blind_result') return `${response.rowCount} row${response.rowCount === 1 ? '' : 's'}`;
  if (response.status === 'blind_rejected') {
    return response.variables?.length ? `waiting for ${response.variables.join(', ')} (fill in Variables)` : `rejected: ${response.reason}`;
  }
  return response.sqlState ? `error ${response.sqlState}` : `error: ${response.reason}`;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatSqlForEditor(value: string, engine: DatabaseEngine = 'postgresql'): string {
  if (!value.trim()) return value;
  try {
    return formatSql(value, {
      language: engine === 'mysql' ? 'mysql' : 'postgresql',
      keywordCase: 'preserve',
      linesBetweenQueries: 1,
      // Keep {{variables}} intact instead of failing or splitting the braces.
      paramTypes: { custom: [{ regex: VARIABLE_TOKEN_SOURCE }] },
    });
  } catch {
    return value;
  }
}

createRoot(document.getElementById('root')!).render(<App />);
