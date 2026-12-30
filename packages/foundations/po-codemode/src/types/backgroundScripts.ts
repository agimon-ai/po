/** Terminal outcome classification for a finished background exec script. */
export type BackgroundScriptOutcome =
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'timed-out'
  | 'approval-pending'
  | 'review-failed'
  | 'blocked';

/** One live background `exec` script, as the session reports it to the page. */
export interface BackgroundScriptView {
  id: string;
  /** The script's first line, so two scripts can be told apart. */
  label: string;
  /** ISO time the script started. */
  startedAt: string;
  /** `reporting` once the script ended and its result is on its way to the agent. */
  status: 'running' | 'reporting';
  /** True once the server accepted a stop request for this running script. */
  stopping?: true;
  /** Total recorded namespace/member calls observed so far (continues counting past 50). */
  callsCount?: number;
  /** Allowlisted name of the most recent recorded call. */
  lastCall?: string;
  /** Explicit server capability flag indicating whether the script detail route can inspect this script. */
  inspectable?: boolean;
}

/** One recently finished background `exec` script retained in memory for inspection. */
export interface RecentBackgroundScriptView {
  id: string;
  label: string;
  startedAt: string;
  endedAt: string;
  expiresAt: string;
  outcome: BackgroundScriptOutcome;
  callsCount?: number;
  lastCall?: string;
  inspectable: boolean;
}

export interface BackgroundScriptsPayload {
  scripts: BackgroundScriptView[];
  recent?: readonly RecentBackgroundScriptView[];
}

export interface InspectRecordedCall {
  name: string;
  tool?: string;
  args?: unknown;
  ok: boolean;
  ms: number;
  error?: string;
  resultText?: string;
  resultTruncated?: boolean;
  imageCount?: number;
}

export interface InspectApprovalView {
  approvalId: string;
  name: string;
  repeat?: boolean;
  reason?: string;
}

export interface InspectRejectionView {
  operation: string;
  code?: string;
  ran: boolean;
}

export interface InspectFailureView {
  kind: string;
  reason: string;
}

export interface BackgroundScriptSummaryView {
  id: string;
  label: string;
  startedAt: string;
  status: 'running' | 'reporting' | 'terminal';
  stopping?: true;
  endedAt?: string;
  expiresAt?: string;
  outcome?: BackgroundScriptOutcome;
  callsCount: number;
  lastCall?: string;
  inspectable: boolean;
}

export interface BackgroundScriptDetailUnchanged {
  unchanged: true;
  rev: number;
  script: BackgroundScriptSummaryView;
}

export interface BackgroundScriptDetailFull {
  unchanged: false;
  rev: number;
  phase: 'live' | 'terminal';
  script: BackgroundScriptSummaryView;
  code: string;
  codeTruncated: boolean;
  consoleTail?: readonly string[];
  outputText?: string;
  outputTruncated: boolean;
  calls: readonly InspectRecordedCall[];
  totalCalls: number;
  omittedCallsCount: number;
  callsTruncated: boolean;
  imageCount: number;
  logPath?: string;
  approvals?: readonly InspectApprovalView[];
  omittedApprovalsCount?: number;
  rejections?: readonly InspectRejectionView[];
  omittedRejectionsCount?: number;
  failure?: InspectFailureView;
}

export type BackgroundScriptDetail = BackgroundScriptDetailUnchanged | BackgroundScriptDetailFull;
