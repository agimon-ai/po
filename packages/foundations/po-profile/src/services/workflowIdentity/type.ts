import type { AgentProfile, ProfileIdentityProvider } from '@agimon-ai/po-config/profiles';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { ProfileProviderChecksService } from '@agimon-ai/po-core/profileIdentity';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

export interface PoWorkflowIdentityOptions {
  readonly fs?: FileSystem;
  /** Required for filesystem-backed reads. */
  readonly path?: Path.Path;
  readonly repoRoot?: string;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Workspace identifier bound to discovery and allocation scopes. */
  readonly workspaceId: () => string | undefined;
  /** Host-scoped provider readiness check registry, read fresh per call. */
  readonly providerChecks?: () => ProfileProviderChecksService | undefined;
  /** Session lifetime abort signal. */
  readonly signal: AbortSignal;
  /** Per-call budget in milliseconds. Defaults to 60_000. */
  readonly timeoutMs?: number;
  /** Optional test seam overriding file-based profile loading. */
  readonly loadProfiles?: (signal: AbortSignal) => Promise<readonly AgentProfile[]>;
  /** Optional test seam overriding file-based persona text reads. */
  readonly readPersona?: (profile: AgentProfile, signal: AbortSignal) => Promise<string>;
}

export interface BindPoWorkflowIdentityOptions extends PoWorkflowIdentityOptions {
  readonly scope: PoServerScopeService;
  /** Effective profiles.identityProvider value. Defaults to 'plugin' when undefined. */
  readonly identityProvider?: ProfileIdentityProvider;
}
