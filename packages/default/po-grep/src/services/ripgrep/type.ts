import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { FilePaths } from '@agimon-ai/po-hashline/files';
import type { Path } from 'effect';

import type { GrepParams } from '../../schemas/grepTool';
import type { GrepResult } from '../grepTool';

/** One ripgrep search, as a host asks for it. */
export interface RipgrepRequest {
  readonly paths: Pick<Path.Path, 'dirname' | 'join'> & FilePaths;
  readonly params: GrepParams;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  /** The session filesystem. The edge form searches through it; the Node form runs ripgrep and does not need it. */
  readonly filesystem?: FileSystem;
  /** Host runtime for spawning ripgrep when not provided through Effect Context. */
  readonly hostRuntime?: PoHostRuntimeService;
}

/** The search result, in the shape the tagging service consumes. */
export type RipgrepResult = GrepResult;
