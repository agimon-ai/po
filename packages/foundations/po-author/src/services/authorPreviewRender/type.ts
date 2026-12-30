import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';

import type {
  AuthorPreviewProvider,
  AuthorPreviewRequest,
  AuthorRenderedPreview,
} from '../../types/authorPreviewRender';

/** The session's document admission: the same inputs Author's document routes resolve and read with. */
export interface AuthorPreviewDocumentAccess {
  readonly path: Parameters<typeof import('@agimon-ai/po-artifact/artifactFiles').openArtifact>[0];
  readonly guardedFiles?: PoGuardedFiles;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly workflowVisible?: ArtifactWorkflowVisibility;
  /** Required on the edge host; ignored by the Node reader. */
  readonly fileSystem?: FileSystem;
}

export interface AuthorPreviewRendererOptions {
  /** Absent outside a session: every built-in preview is then `unavailable`. */
  readonly access?: AuthorPreviewDocumentAccess;
  /** The canvas type for a path, handed to each provider's `match`. */
  readonly typeForPath: (path: string) => string;
  /** Reports a provider that threw, once per id. */
  readonly warn: (message: string) => void;
}

export interface AuthorPreviewRenderer {
  render(request: AuthorPreviewRequest, signal?: AbortSignal): Promise<AuthorRenderedPreview>;
  /** Throws on a bad or duplicate id. */
  register(provider: AuthorPreviewProvider): { dispose(): void };
}
