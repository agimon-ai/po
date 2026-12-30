import type {
  CalendarAction,
  CalendarEvent,
  CalendarEventInput,
  CalendarEventDraft,
  CalendarEventSource,
  CalendarOwner,
} from '../../types/calendar';
import type { CalendarEventPage, CalendarListView, CalendarHistoryView } from '../../types/calendarApi';
import type { CalendarStore } from '../calendarStore/type';

export interface CalendarDirectory {
  resolveSession?(id: string): Promise<{ workspaceId: string } | undefined>;
  resolveWorkspace?(id: string): Promise<{ id: string; name: string } | undefined>;
  workspaces(): readonly {
    id: string;
    name: string;
    path: string;
    active: boolean;
  }[];
  sessions(): readonly {
    sessionId: string;
    workspaceId?: string;
    cwd: string;
    name?: string;
  }[];
  dormant(): readonly {
    sessionId: string;
    workspaceId: string;
    name: string;
  }[];
  canonicalPath(path: string): Promise<string>;
  validateCwd?(target: Extract<import('../../types/calendar').CalendarTarget, { kind: 'newSession' }>): Promise<void>;
}
export interface CalendarScopeOptions {
  owner: CalendarOwner;
  /** Trusted creator of events this scope writes. Never read from a draft. The scope adds this host's id. */
  creator?: import('../../types/calendar').CalendarCreatorSource;
  now?: () => number;
  /** Node central home for new events. Existing local ids and source homes never move. */
  central?: {
    enabled(): boolean;
    prepare(event: CalendarEventDraft, grant?: unknown): Promise<CalendarEventInput>;
    call(
      method: string,
      args: unknown[],
      caller?: import('@agimon-ai/po-core/packageApi').PoApiCaller | null,
    ): Promise<unknown>;
  };
  client?: import('@agimon-ai/po-core').PoFederationClient;
  store: CalendarStore;
  directory: CalendarDirectory;
  scheduler: {
    changed(): void | Promise<void>;
    runNow(id: string): Promise<{ state: string }>;
  };
  /** Present only in scopes built inside a session that can run plugin actions. */
  validateAssignment?: (event: CalendarEventInput) => Promise<void>;
  validateAction?: (action: CalendarAction) => Promise<void>;
  /** Stops a running workflow or action fire when its event is cancelled. */
  abort?: (eventId: string) => void;
  /** Opens a session allowed to change one event, starting with `prompt`. Absent where sessions cannot be prompted. */
  startChange?: (change: {
    eventId: string;
    workspaceId: string;
    cwd: string;
    name: string;
    prompt: string;
  }) => Promise<{ sessionId: string }>;
  /** Optional trusted audit trail reporter for committed semantic event mutations. */
  auditTrail?: import('../calendarAudit/type').CalendarAuditRecorder;
  /** Admitted invocation used for structured post-commit audit logging. */
  invocation?: Pick<typeof import('@agimon-ai/po-core/pluginAbi').PoInvocation.Service, 'runExit'>;
}
export interface CalendarScope {
  readonly owner: CalendarOwner;
  /** With `tz`, each listed event also carries its first run of every local day in range. `filters` is untrusted. */
  list(from: number, to: number, cursor?: string, tz?: string, filters?: unknown): Promise<CalendarListView>;
  /** Catalogue page by stable id. `includePeers` is internal: same-workspace, same-host peer sessions appear as busy only. */
  page(input?: unknown, includePeers?: boolean): Promise<CalendarEventPage>;
  listOwned(): Promise<CalendarEvent[]>;
  create(input: unknown, caller?: import('@agimon-ai/po-core/packageApi').PoApiCaller | null): Promise<CalendarEvent>;
  /** `expectedRevision` makes the write refuse, atomically, if the event is no longer at the revision that was reviewed. */
  update(
    id: string,
    patch: unknown,
    expectedRevision?: number,
    caller?: import('@agimon-ai/po-core/packageApi').PoApiCaller | null,
  ): Promise<CalendarEvent>;
  /** `expectedRevision` is checked atomically with pause, resume and cancel. Run-now refuses it. */
  action(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'run-now',
    expectedRevision?: number,
    caller?: import('@agimon-ai/po-core/packageApi').PoApiCaller | null,
  ): Promise<CalendarEvent>;
  history(id: string, cursor?: string): Promise<CalendarHistoryView>;
  /** Hands the person's change request for an owned event to a new session. */
  ask(id: string, input: unknown): Promise<{ sessionId: string }>;
  /** Plugin sync: one event per owner, package and external id. Ownership comes from this scope. */
  writeSourced(
    source: CalendarEventSource,
    draft: Omit<CalendarEventDraft, 'owner'>,
    mode: 'create' | 'upsert',
  ): Promise<CalendarEvent>;
  cancelSourced(source: CalendarEventSource): Promise<CalendarEvent | undefined>;
  listSourced(packageName: string): Promise<CalendarEvent[]>;
  /** A package's events owned here or at any level this scope can see. */
  listVisibleSourced(packageName: string): Promise<CalendarEvent[]>;
  /** Synchronous on a host that lists its own sessions; a remote Calendar answers asynchronously. */
  targets(): CalendarTargets | Promise<CalendarTargets>;
}
export interface CalendarTargets {
  workspaces: ReturnType<CalendarDirectory['workspaces']>;
  sessions: {
    sessionId: string;
    workspaceId?: string;
    name: string;
    asleep: boolean;
  }[];
}
