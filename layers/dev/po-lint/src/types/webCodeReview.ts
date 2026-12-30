/**
 * View types shared by the session publisher, the hub channel, and the web plugin.
 * Wire JSON only, no node types, so the cockpit bundle can carry them.
 */

/** Files of one service boundary, grouped the way review batches them. */
export interface CodeReviewBoundaryView {
  boundary: string;
  files: number;
  /** Epoch milliseconds the oldest of these files started reviewing; set only while reviewing. */
  startedAt?: number;
}

/**
 * Errors are `sent` once Po delivered them, or `queued` until the agent settles.
 * Warnings stay `held` for the person until they ask, then read `requested`.
 */
export type CodeReviewDelivery = 'sent' | 'queued' | 'held' | 'requested';

export interface CodeReviewFindingView {
  key: string;
  /** Stable per-finding identity across rounds, matching po-review's ReviewFindingView.fingerprint. */
  fingerprint?: string;
  /** Workspace-relative. */
  path: string;
  line?: number;
  /** Hashline anchor (`12#abc`) checked against the reviewed content. */
  anchor?: string;
  ruleId: string;
  severity: 'error' | 'warn';
  message: string;
  reviewers?: string[];
  delivery: CodeReviewDelivery;
  /** The anchored line as it reads now. Absent without an anchor, or when the line has changed. */
  code?: string;
  /** The lines around `code`, itself included, so the person can read it in place. Present only with `code`. */
  context?: { line: number; text: string }[];
  /** The file no longer has the anchored line where the review saw it. */
  changed?: boolean;
}

export interface CodeReviewView {
  /** `unavailable` without the Team layer: only rules and preflight run. */
  reviewer: 'available' | 'unavailable' | 'disabled';
  reviewing: CodeReviewBoundaryView[];
  waiting: CodeReviewBoundaryView[];
  reviewed: number;
  failed: number;
  /** Epoch milliseconds of the last recorded review. */
  lastReviewAt?: number;
  findings: CodeReviewFindingView[];
  /** Po stopped automatic follow-ups after 3 in a row while an error still waits; the person sends it. */
  followUpsPaused?: true;
}

/** `fix` asks Po to fix the findings; `rules` asks it to adjust the rules that raised them. */
export type CodeReviewRequestKind = 'fix' | 'rules';

export interface CodeReviewRequest {
  kind: CodeReviewRequestKind;
  keys: string[];
  /** The person's own words about the findings, passed to Po as written. */
  comment?: string;
}

export interface CodeReviewRequestResult {
  requested: number;
}
