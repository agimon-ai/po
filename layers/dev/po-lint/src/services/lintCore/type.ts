import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PO_MODULE_LOADER_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { EvalResult, ResolvedConfig } from '../../types/vibeLint';
import type { CheckOptions } from '../checkService/type';
import type { PatternMatch } from '../patternService/type';
import type { WorkspaceEngine } from '../workspaceEngine/type';

export interface LintCoreOptions {
  readonly engine?: WorkspaceEngine;
  fs: FileSystem;
  invocation?: typeof PoInvocation.Service;
  path: Path.Path;
  moduleLoader: typeof PO_MODULE_LOADER_CONTRACT.Service;
  workspaceRoot: string;
  homeDirectory: string;
}

export interface LintCore {
  load(file: string): Promise<ResolvedConfig>;
  patterns(file: string): Promise<PatternMatch[]>;
  patternsForPath(file: string, signal?: AbortSignal): Promise<readonly [string, PatternMatch[]]>;
  boundary(file: string): Promise<{ boundaryId: string; boundaryName?: string; configRoot: string }>;
  /** Forgets loaded config, rule plugins and cached evaluations; the next call reads them from disk. */
  invalidate(): void;
  join?(): Promise<void>;
  close?(): Promise<void>;
  check(files: string[], options?: CheckOptions): Promise<EvalResult>;
}
