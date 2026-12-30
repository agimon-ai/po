import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { EvalResult, Violation } from '../../types/vibeLint';
import type { ReviewLimiter } from '../reviewLimiter/type';
import type { WorkspaceEngine } from '../workspaceEngine/type';

export interface ReviewFile {
  path: string;
  configRoot: string;
  boundaryId: string;
  /** The configured boundary name, for display; absent when the file belongs to no boundary. */
  boundaryName?: string;
  contentHash: string;
  reviewerPlan?: string;
  reviewedHash?: string;
  status: 'pending' | 'reviewing' | 'reviewed' | 'failed';
  generation: number;
  configFingerprint: string;
  /** Epoch milliseconds this version started reviewing; reported by `status()` only while reviewing. */
  startedAt?: number;
}

export interface ReviewCheckpoint {
  version: 1;
  files: ReviewFile[];
  results: { key: string; result: EvalResult; files: ReviewFile[] }[];
  delivered: string[];
  folded?: string[];
  followUps?: number;
  pauseNotified?: boolean;
  requested?: string[];
  lastReviewAt?: number;
}

/** A recorded result whose files still match their tracked versions, whether or not it was delivered. */
export interface CurrentFinding {
  key: string;
  result: EvalResult;
  delivered: boolean;
}

export type TrackedFile = Omit<ReviewFile, 'generation' | 'status' | 'reviewedHash' | 'startedAt'>;

export interface SessionReviewState {
  track(file: TrackedFile, mode?: 'queue-only'): void;
  trackMany(files: readonly TrackedFile[], mode?: 'queue-only'): void;
  /** Wait for session-owned work, even after disposal has cancelled it. */
  join(): Promise<void>;
  settle(signal?: AbortSignal, reviewerPlan?: string): Promise<EvalResult[]>;
  checkpoint(): ReviewCheckpoint;
  acceptExplicit(files: ReviewFile[], result: EvalResult, previous?: ReadonlyMap<string, ReviewFile>): void;
  restore(value: unknown): void;
  /** Claim new findings synchronously, limiting warnings across all current results. */
  takeUnfolded(warningLimit: number): EvalResult[];
  /** Remember only violations actually returned by an explicit tool. */
  markFolded(violations: readonly Violation[]): void;
  consumeFindings(): { key: string; result: EvalResult }[];
  /** Every current result, delivered or not, for the cockpit view. Never acknowledges. */
  findings(): CurrentFinding[];
  acknowledge(keys: string[]): void;
  /** Record finding keys the person asked Po about. */
  request(keys: string[]): void;
  requested(): ReadonlySet<string>;
  status(): { files: ReviewFile[]; queued: number; inFlight: number; lastReviewAt?: number };
  suspend(): void;
  invalidate(): void;
  /** Drop a file deleted from disk from the ledger, so status and reload stop resolving it. */
  forget(path: string): void;
  dispose(): void;
}

/** One selection shared by the queue deadline, the evaluator and its accepted file versions. */
export interface PreparedReview {
  reviewerPlan?: string;
  timeoutMs: number;
  fingerprints: ReadonlyMap<string, string>;
  review(files: string[], signal: AbortSignal): Promise<EvalResult>;
}

export interface ReviewStateOptions {
  path: Pick<Path.Path, 'dirname'>;
  sessionId: string;
  timeoutMs: number;
  local: ReviewLimiter;
  global: ReviewLimiter;
  signal: AbortSignal;
  invocation?: typeof PoInvocation.Service;
  prepare?(files: string[], signal: AbortSignal, drain: Map<string, unknown>): Promise<PreparedReview>;
  review?(files: string[], signal: AbortSignal): Promise<EvalResult>;
  /** The content digest, or undefined when the file was deleted; a deleted file leaves the ledger. */
  hash(file: string): Promise<string | undefined>;
  /** Called after any change the cockpit view would show. */
  onChange?(): void;
}

export interface ReviewState {
  readonly engine?: WorkspaceEngine;
  local: ReviewLimiter;
  attach(options: Omit<ReviewStateOptions, 'local'>): SessionReviewState;
  dispose(): void;
}
