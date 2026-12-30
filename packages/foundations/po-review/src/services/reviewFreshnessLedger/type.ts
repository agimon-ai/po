import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface LedgerOptions {
  readonly fs: FileSystem;
  readonly path: Pick<Path.Path, 'dirname'>;
  readonly sessionId: string;
  readonly baseDirectory: string;
}

export interface Lineage {
  lineageId: string;
  scope: string;
  targetHash: string;
  generation: number;
  updatedAt: number;
  contentHash: string;
  reviewDigest: string;
  clean?: boolean;
  verdict: 'unknown' | 'passed' | 'rejected';
  rejected: { rule: string; digests: string[] }[];
  signature?: number[];
  lease?: { expiresAt: number; token: string };
}
export interface Ledger {
  version: 1;
  salt: string;
  entries: Lineage[];
}
