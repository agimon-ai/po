import type { PoHubSessionService, PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
export interface ReportRow {
  entry_seq: number;
  report_key: string;
  child_session_id: string | null;
  episode: number | null;
  parent_session_id: string;
  workspace_id: string;
  state: 'open' | 'reported' | 'delivered' | 'unavailable';
  steers: number;
  outcome: PoChildReportOutcome | null;
  text: string | null;
  summary: string | null;
  context_json: string | null;
  revived_parent: number;
  admit_failures: number;
  delivery_id: string | null;
  host_key: string | null;
  host_payload: string | null;
  reported_at: number | null;
}
export type ChildReportSessions = Pick<
  PoHubSessionService,
  'scopes' | 'dormant' | 'revive' | 'release' | 'directoryReady' | 'isLive'
>;

export type ChildReportLedgerOptions = {
  readonly storage: ChildReportStorage;
  readonly sessions: ChildReportSessions;
  readonly onNotice: (text: string) => void;
  readonly now?: () => number;
  /** Retry and restart sweep period. Zero disables the timer (tests call `sweep`). */
  readonly sweepMs?: number;
};
export interface ChildReportTransaction {
  latest(child: string): Promise<ReportRow | undefined>;
  report(
    outcome: PoChildReportOutcome,
    text: string,
    context: string,
    reported: number,
    updated: number,
    key: string,
  ): Promise<void>;
  claim(keys: string[], id: string): Promise<number>;
  markStale(context: string, key: string, previous: string): Promise<void>;
  insertEpisode(
    key: string,
    child: string,
    episode: number,
    parent: string,
    workspace: string,
    updated: number,
  ): Promise<void>;
  findHost(key: string): Promise<ReportRow | undefined>;
  merge(
    host: string,
    payload: string,
    outcome: PoChildReportOutcome,
    summary: string | null,
    context: string,
    updated: number,
    key: string,
  ): Promise<void>;
  insertReport(
    key: string,
    child: string | null,
    episode: number | null,
    parent: string,
    workspace: string,
    outcome: PoChildReportOutcome,
    summary: string | null,
    context: string,
    payload: string,
    reported: number,
    updated: number,
  ): Promise<number>;
}
export interface ChildReportStorage extends ChildReportTransaction {
  transaction<T>(run: (tx: ChildReportTransaction) => Promise<T>): Promise<T>;
  resetRevivals(): Promise<void>;
  setState(keys: readonly string[], state: ReportRow['state'], now: number): Promise<void>;
  pending(parent: string, limit: number): Promise<ReportRow[]>;
  revive(keys: string[]): Promise<void>;
  fail(keys: string[]): Promise<void>;
  parents(after: string, first: boolean, limit: number): Promise<{ parent_session_id: string }[]>;
  open(after: number, limit: number): Promise<ReportRow[]>;
  steer(now: number, key: string): Promise<{ steers: number } | undefined>;
  close?(): Promise<void>;
}
