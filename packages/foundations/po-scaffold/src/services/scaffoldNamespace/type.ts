import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { FileSystem, PoConfinedWriteService } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ScaffoldHostKind } from '../../types/apiRoutes';
import type { ScaffoldLibrary } from '../scaffoldLibrary/type';

export interface ScaffoldNamespaceOptions {
  readonly path: Path.Path;
  readonly sessionId: string;
  /** Aborts when the session root unwinds. */
  readonly signal: AbortSignal;
  readonly library: ScaffoldLibrary;
  /** The checkout workspace paths are relative to; absent when the session has none. */
  readonly workspaceRoot?: string;
  /** This session's artifact folder, for `destination: 'artifact'`. */
  readonly artifactRoot?: string;
  readonly workflowVisible?: ArtifactWorkflowVisibility;
  /** Writes scaffolded files. */
  readonly fs: FileSystem;
  /** Host-bound confined workspace writer; when absent, workspace preview/create/add fail closed with 503. */
  readonly confinedWrite?: PoConfinedWriteService;
  readonly assertAvailable: () => void;
}

export interface ScaffoldAuthorNamespaceOptions {
  /** Where the approval card reads the person's language. */
  readonly scope?: Pick<PoServerScopeService, 'resolve'>;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly library: ScaffoldLibrary;
  /** What `host` sets reach, for the approval card; a computer unless the host is hosted. */
  readonly host?: ScaffoldHostKind;
  /** Throws once Help mode ends or the session is gone. */
  readonly assertAvailable: () => void;
}
