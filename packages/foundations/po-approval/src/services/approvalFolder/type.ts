import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { ApprovalRecord } from '../approvalStore/type';

/** Reads one pin's verified immutable snapshot bytes; undefined when missing or tampered. */
export type ApprovalPinReader = (pinIndex: number) => Promise<Uint8Array | undefined>;

export interface ApprovalFolderOptions {
  readonly fs: FileSystem;
  readonly fsContext: Parameters<FileSystem['exists']>[1];
  /** The session artifact root, or undefined when artifact storage is not bound here. */
  artifactRoot(): Promise<string | undefined>;
  /** Non-blocking IO failures; folder writes fail open. */
  onError?(error: unknown): void;
}

/** Writes one approval's `approvals/<folder>/` bundle in the session artifacts. Never touches `ownerOnly` records. */
export interface ApprovalFolderService {
  /** Creates the folder and writes `summary.md`. Resolves the session-relative folder, or undefined when skipped or failed. */
  ensure(record: ApprovalRecord): Promise<string | undefined>;
  /** Copies report and assistant pins from verified snapshot bytes into the folder. Request pins are never copied. */
  syncPins(record: ApprovalRecord, folder: string, readPinBytes: ApprovalPinReader): Promise<void>;
  /** Rewrites `summary.md` with the current state once an outcome is delivered. */
  recordOutcome(record: ApprovalRecord): Promise<void>;
}
