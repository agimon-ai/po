import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { SpreadsheetEngine } from '../spreadsheetEngine/type';
export interface SpreadsheetFiles {
  /** Canonical, symlink-resolved path. */
  canonical(path: string): Promise<string>;
  size(path: string): Promise<number>;
  read(path: string): Promise<Uint8Array>;
}

export interface SpreadsheetApiOptions {
  invocation: typeof PoInvocation.Service;
  onNotice?: (message: string) => void;
  path: Pick<Path.Path, 'isAbsolute' | 'resolve' | 'relative' | 'sep' | 'basename' | 'extname'>;
  /** The session's working directory; workbooks are read only from inside it. */
  cwd: string;
  /** The session's artifact folder, for `artifact:<relative>` paths as Author names them. */
  artifactRoot?: string;
  files: SpreadsheetFiles;
  /**
   * Replaces `relative` under the canonical workspace `root` only while its SHA-256 is still
   * `expectedSha256`, and answers the new SHA-256. The route passes Po's root-bound replace.
   */
  save: (target: { root: string; relative: string; bytes: Uint8Array; expectedSha256: string }) => Promise<string>;
  /** GridCraft, in a worker on Node; every open workbook lives inside it. */
  engine: SpreadsheetEngine;
  /** Optional audit trail recorder, resolved lazily when `po/audit-trail` is mounted. */
  auditTrail?: () => AuditTrailService | undefined;
}
