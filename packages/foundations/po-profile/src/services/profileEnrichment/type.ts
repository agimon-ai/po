import type {
  ProfileBrowserBinding,
  ProfileIntegrationBinding,
  ProfileSecretReference,
} from '@agimon-ai/po-config/profiles';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

export type ProfileEnrichmentReason = 'before-agent-start' | 'browser-launch';
export type ProfileEnrichmentIntegrationIdentity = Pick<
  ProfileIntegrationBinding,
  'provider' | 'organizationId' | 'mailboxId' | 'credentialRef'
>;
export interface ProfileEnrichmentContext {
  readonly profileName: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly integration?: ProfileEnrichmentIntegrationIdentity;
  readonly baseGeneration: number;
  readonly reason: ProfileEnrichmentReason;
}
export type ProfileEnrichmentSecretReference = Omit<ProfileSecretReference, 'purposes' | 'allowedTargets'> & {
  readonly purposes?: readonly ('browser' | 'proxy')[];
};
export interface ProfileEnrichmentPatch {
  readonly browser?: ProfileBrowserBinding;
  readonly secrets?: Readonly<Record<string, ProfileEnrichmentSecretReference>>;
  readonly extensions?: Readonly<Record<string, unknown>>;
}
export interface ProfileEnrichmentHook {
  readonly id: string;
  readonly order?: number;
  readonly provider?: string;
  enrich(
    context: ProfileEnrichmentContext,
    signal: AbortSignal,
  ): ProfileEnrichmentPatch | undefined | Promise<ProfileEnrichmentPatch | undefined>;
}
export interface ProfileEnrichmentHookRegistration {
  dispose(): void;
  invalidate(): void;
}
export interface ProfileEnrichmentHookRegistry {
  readonly instanceId: string;
  register(hook: ProfileEnrichmentHook): ProfileEnrichmentHookRegistration;
  snapshot(): readonly ProfileEnrichmentHook[];
  revision(): number;
  subscribe(listener: () => void): () => void;
}
export type ProfileEnrichmentFollowScope = Pick<PoServerScopeService, 'level' | 'follow'>;
export type ScopedProfileEnrichmentHook = ProfileEnrichmentHook & {
  readonly scope: ProfileEnrichmentFollowScope['level'];
};
export interface ProfileEnrichmentView {
  snapshot(): readonly ScopedProfileEnrichmentHook[];
  revision(): string;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}
