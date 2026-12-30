import type { Violation } from '../../types/vibeLint';
import type { CurrentFinding, ReviewFile } from '../reviewState/type';

export interface CodeReviewViewInput {
  relative(file: string): string;
  digest: (value: string) => Promise<string>;
  reviewerAvailable: boolean;
  reviewerDisabled?: boolean;
  /** Automatic follow-ups reached their cap; queued errors wait for the person. */
  followUpsPaused?: boolean;
  status: { files: ReviewFile[]; lastReviewAt?: number };
  findings: CurrentFinding[];
  requested: ReadonlySet<string>;
  /** The file's lines as they read now, or undefined when it cannot be read. */
  readLines(file: string): Promise<string[] | undefined>;
}

/** One violation of a current result, with the identity the cockpit sends back. */
export interface FindingEntry {
  key: string;
  /** The recorded result this violation belongs to, the unit Po acknowledges. */
  resultKey: string;
  violation: Violation;
  boundary?: string;
  /** Whether Po already delivered the result this violation belongs to. */
  delivered: boolean;
}

export interface RequestMessage {
  text: string;
  notice: string;
}
