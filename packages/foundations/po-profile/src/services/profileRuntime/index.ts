import {
  parseProfileBinding,
  parseProfileVaultSecrets,
  type ProfileIntegrationBinding,
  type ProfileSettings,
  type ProfileSecretReference,
  type ProfileVaultSecretReference,
} from '@agimon-ai/po-config/profiles';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, References } from 'effect';

import { PROFILE_RUNTIME_SERVICE } from '../../constants/profileRuntime';
import type { CloudCredentials } from '../../types/cloudCredentials';
import type { ProfileEnrichmentReason } from '../profileEnrichment';
import { ProfileOverlay } from '../profileOverlay';
import type {
  ProfileBrowserResources,
  ProfileProviderFactory,
  ProfileInputSecretRequest,
  ProfileRuntime,
  ProfileRuntimeOptions,
  ProfileRuntimeSelectCapture,
  ProfileRuntimeSnapshot,
  ProfileSecretRequest,
  ProfileSecretResolver,
  VerifiedAppliedProfileTenancy,
} from './type';

const NO_RESOURCES: ProfileBrowserResources = Object.freeze({});
const UNAVAILABLE = 'Profile integration provider is unavailable';
const INVALIDATED = 'Profile operation was invalidated';
/** Vault namespace for secrets saved from the composer; po-vault's `VAULT_SECRETS_NAMESPACE` writes it. */
const VAULT_SECRETS_NAMESPACE = 'secrets';
const ALIAS_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
const FAILURE_REASON_PATTERN = /^[a-z][a-z0-9_]{2,63}$/u;
const INITIALIZATION_FAILED = 'Profile provider initialization failed';

const INITIALIZATION_FAILURE_REASON = 'provider_initialization_failed';

/** Keep only the provider's safe diagnostic reason, never its message, stack or cause. */
function initializationReason(cause: unknown): string {
  try {
    const candidate = typeof cause === 'object' && cause !== null && 'reason' in cause ? cause.reason : undefined;
    return typeof candidate === 'string' && FAILURE_REASON_PATTERN.test(candidate)
      ? candidate
      : INITIALIZATION_FAILURE_REASON;
  } catch {
    // A provider getter or proxy can throw sensitive data. Never log or propagate it.
    return INITIALIZATION_FAILURE_REASON;
  }
}

function initializationFailure(cause: unknown): Error & { reason: string } {
  return Object.assign(new Error(INITIALIZATION_FAILED), { reason: initializationReason(cause) });
}

function detachSettings(source: Readonly<ProfileSettings>): Readonly<ProfileSettings> {
  return Object.freeze({
    ...(source.preset === undefined ? {} : { preset: source.preset }),
    ...(source.domains === undefined ? {} : { domains: Object.freeze([...source.domains]) as string[] }),
    ...(source.instructions === undefined ? {} : { instructions: source.instructions }),
    ...(source.model === undefined ? {} : { model: source.model }),
    ...(source.thinking === undefined ? {} : { thinking: source.thinking }),
    ...(source.roles === undefined ? {} : { roles: Object.freeze([...source.roles]) as string[] }),
    ...(source.content === undefined
      ? {}
      : {
          content: Object.freeze({
            ...(source.content.gender === undefined ? {} : { gender: source.content.gender }),
            ...(source.content.channels === undefined
              ? {}
              : { channels: Object.freeze([...source.content.channels]) as string[] }),
            ...(source.content.videoVoice === undefined ? {} : { videoVoice: source.content.videoVoice }),
          }),
        }),
    ...(source.routines === undefined
      ? {}
      : {
          routines: Object.freeze(
            source.routines.map(({ checks, kpis, ...routine }) => {
              const copy = {
                ...routine,
                checks: [...checks],
                ...(kpis === undefined
                  ? {}
                  : {
                      kpis: kpis.map((kpi) =>
                        Object.freeze({
                          ...kpi,
                          ...(kpi.objectiveRef && { objectiveRef: Object.freeze({ ...kpi.objectiveRef }) }),
                          ...(kpi.metricRef && { metricRef: Object.freeze({ ...kpi.metricRef }) }),
                        }),
                      ),
                    }),
              };
              Object.freeze(copy.checks);
              if (copy.kpis) Object.freeze(copy.kpis);
              return Object.freeze(copy);
            }),
          ),
        }),
    ...(source.objectives === undefined
      ? {}
      : {
          objectives: Object.freeze(
            source.objectives.map((objective) =>
              Object.freeze(
                objective.window === undefined
                  ? { ...objective }
                  : { ...objective, window: Object.freeze({ ...objective.window }) },
              ),
            ),
          ),
        }),
    ...(source.wake === undefined ? {} : { wake: Object.freeze({ ...source.wake }) }),
  });
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Projects only the minimal verified tenancy facts matching po-network's
 * VerifiedObjectiveProfileTenancy, failing closed on absent or mismatched fields.
 */
function projectVerifiedAppliedTenancy(
  verified: VerifiedAppliedProfileTenancy | undefined,
  snapshot: ProfileRuntimeSnapshot,
  authority: IntelligenceAuthorityContext,
): VerifiedAppliedProfileTenancy | undefined {
  if (!verified || !snapshot.profileName || verified.profileName !== snapshot.profileName) {
    return undefined;
  }

  if (verified.scope === 'personal') {
    const principalIssuer = nonEmptyString(verified.principalIssuer);
    const principalSubject = nonEmptyString(verified.principalSubject);
    if (principalIssuer !== undefined && principalIssuer !== authority.principalIssuer) {
      return undefined;
    }
    if (principalSubject !== undefined && principalSubject !== authority.principalSubject) {
      return undefined;
    }
    return Object.freeze({
      scope: 'personal' as const,
      profileName: snapshot.profileName,
      ...(principalIssuer === undefined ? {} : { principalIssuer }),
      ...(principalSubject === undefined ? {} : { principalSubject }),
    });
  }

  if (verified.scope === 'org-seat') {
    const orgProfileId = nonEmptyString(verified.orgProfileId);
    const workspaceId = nonEmptyString(verified.workspaceId);
    const sessionId = nonEmptyString(verified.sessionId);
    if (
      !orgProfileId ||
      !workspaceId ||
      !sessionId ||
      typeof verified.version !== 'number' ||
      !Number.isFinite(verified.version) ||
      verified.version < 0
    ) {
      return undefined;
    }
    if (sessionId !== authority.sessionId) return undefined;
    if (authority.workspaceId === undefined || workspaceId !== authority.workspaceId) return undefined;
    const org = nonEmptyString(verified.org);
    const seatId = nonEmptyString(verified.seatId);
    return Object.freeze({
      scope: 'org-seat' as const,
      profileName: snapshot.profileName,
      orgProfileId,
      ...(org === undefined ? {} : { org }),
      version: verified.version,
      workspaceId,
      sessionId,
      ...(seatId === undefined ? {} : { seatId }),
    });
  }

  return undefined;
}
/** A single selected profile and provider, owned by one session, not a provider registry. */
class SessionProfileRuntime implements ProfileRuntime {
  private browserResources = NO_RESOURCES;
  private controller = new AbortController();
  private snapshot: ProfileRuntimeSnapshot;
  private readonly overlay?: ProfileOverlay;
  private provider?: { name: string; factory: ProfileProviderFactory };
  private connection?: ProfileSecretResolver;
  private transition: Promise<void> = Promise.resolve();
  private retirement: Promise<void> = Promise.resolve();
  private readonly pending = new Set<Promise<void>>();
  private initializing = false;
  private disposed = false;
  private disposal?: Promise<void>;
  private hostedCredentials = false;
  private publishedGeneration = 0;
  private readonly listeners = new Set<(snapshot: ProfileRuntimeSnapshot) => void>();

  constructor(private readonly options: ProfileRuntimeOptions) {
    this.snapshot = this.capture(options.profileName, 1);
    if (options.enrichment) this.overlay = new ProfileOverlay(options.enrichment, options);
  }

  private readCloudCredentials(): CloudCredentials | undefined {
    const credentials = this.options.cloudCredentials;
    this.hostedCredentials ||= credentials !== undefined;
    return credentials;
  }

  private capture(
    profileName: string | undefined,
    generation: number,
    preCaptured?: ProfileRuntimeSelectCapture,
  ): ProfileRuntimeSnapshot {
    const credentials = () => this.readCloudCredentials();
    const binding =
      profileName === undefined
        ? undefined
        : preCaptured !== undefined
          ? preCaptured.binding
          : this.options.readBinding(profileName);
    const env =
      profileName === undefined
        ? undefined
        : preCaptured !== undefined
          ? preCaptured.env
          : this.options.readEnv?.(profileName);
    const sourceSettings =
      profileName === undefined
        ? undefined
        : preCaptured !== undefined
          ? preCaptured.settings
          : this.options.readSettings?.(profileName);
    const playbookHash =
      profileName === undefined
        ? undefined
        : preCaptured !== undefined
          ? preCaptured.playbookHash
          : this.options.readPlaybookHash?.(profileName);
    const sourceSecrets =
      profileName === undefined
        ? undefined
        : preCaptured !== undefined
          ? preCaptured.secrets
          : this.options.readSecrets?.(profileName);
    const secrets = sourceSecrets === undefined ? undefined : parseProfileVaultSecrets(sourceSecrets);
    if (secrets && Object.keys(secrets).some((name) => binding?.secrets && Object.hasOwn(binding.secrets, name))) {
      throw new Error('Profile secret aliases must be unique');
    }
    const integration = binding === undefined ? undefined : (this.options.parseBinding ?? parseProfileBinding)(binding);
    const grants = integration?.browserResources?.filter((name) => preCaptured?.browserGrants?.includes(name));
    this.browserResources = grants?.length
      ? Object.freeze(
          Object.fromEntries(
            grants.map((name) => [
              name,
              Object.freeze({ mode: 'extension' as const, profileName: 'po-shared-' + name }),
            ]),
          ),
        )
      : NO_RESOURCES;
    return Object.freeze({
      // Hosted authority may bind after construction or be replaced without changing profile identity.
      get credentialOrigins() {
        const current = credentials();
        return current ? Object.freeze([...current.allowedOrigins]) : undefined;
      },
      ...(profileName === undefined ? {} : { profileName }),
      ...(integration === undefined ? {} : { integration }),
      ...(integration?.browser ? { browser: integration.browser } : {}),
      ...(env === undefined ? {} : { env: Object.freeze({ ...env }) }),
      ...(secrets === undefined ? {} : { secrets }),
      ...(sourceSettings === undefined ? {} : { settings: detachSettings(sourceSettings) }),
      ...(playbookHash === undefined ? {} : { playbookHash }),
      generation,
      signal: this.controller.signal,
    });
  }

  readBrowserResources(): ProfileBrowserResources {
    return this.readApplied() ? this.browserResources : NO_RESOURCES;
  }

  readSelection(): ProfileRuntimeSnapshot {
    return this.overlay?.read(this.snapshot) ?? this.snapshot;
  }

  private isApplied(snapshot: ProfileRuntimeSnapshot): boolean {
    if (this.disposed || this.snapshot !== snapshot || snapshot.signal.aborted || this.initializing) return false;
    if (snapshot.integration && !this.connection) return false;
    return true;
  }

  readApplied(): ProfileRuntimeSnapshot | undefined {
    return this.isApplied(this.snapshot) ? this.readSelection() : undefined;
  }

  readAppliedBase(): ProfileRuntimeSnapshot | undefined {
    return this.isApplied(this.snapshot) ? this.snapshot : undefined;
  }

  invalidateSources(): void {
    this.overlay?.invalidate(true);
  }

  async ensureEnriched({
    reason = 'before-agent-start',
    signal,
  }: { reason?: ProfileEnrichmentReason; signal?: AbortSignal } = {}): Promise<void> {
    signal?.throwIfAborted();
    const base = this.snapshot;
    const connection = this.connection;
    try {
      await this.overlay?.ensure(
        base,
        connection,
        () => this.isApplied(base) && this.connection === connection,
        reason,
        signal,
      );
    } catch {
      // Registry and metadata errors cannot turn optional browser setup into an admission failure.
      signal?.throwIfAborted();
    }
  }

  async verifyAppliedTenancy(
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ): Promise<VerifiedAppliedProfileTenancy | undefined> {
    if (this.disposed || signal.aborted) return undefined;
    const verifier = this.options.verifyAppliedTenancy;
    if (!verifier) return undefined;
    const snapshot = this.readAppliedBase();
    if (!snapshot?.profileName) return undefined;
    let verified: VerifiedAppliedProfileTenancy | undefined;
    try {
      verified = await verifier(snapshot, authority, signal);
    } catch {
      return undefined;
    }
    if (this.disposed || signal.aborted || snapshot.signal.aborted) return undefined;
    if (!this.isApplied(snapshot) || this.snapshot !== snapshot) return undefined;
    return projectVerifiedAppliedTenancy(verified, snapshot, authority);
  }

  subscribe(listener: (snapshot: ProfileRuntimeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publishIfReady(snapshot: ProfileRuntimeSnapshot): void {
    if (!this.isApplied(snapshot) || this.publishedGeneration === snapshot.generation) return;
    this.publishedGeneration = snapshot.generation;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot);
      } catch (error) {
        (this.options.runLog ?? Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info')))(
          Effect.logWarning('[po-profile] Profile runtime subscriber failed.', {
            generation: snapshot.generation,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  }

  invalidate(): void {
    this.controller.abort();
    this.overlay?.invalidate();
    const connection = this.connection;
    this.connection = undefined;
    if (connection) {
      this.retirement = this.retirement.then(async () => {
        try {
          await connection.dispose();
        } catch {
          throw new Error('Profile provider disposal failed');
        }
      });
      void this.track(this.retirement);
    }
  }

  private track(work: Promise<void>): Promise<void> {
    this.pending.add(work);
    // Keep rejection observable through ready/dispose while preventing an unhandled
    // rejection when selection invalidates an initialization before its owner awaits it.
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
    return work;
  }

  private initialize(): Promise<void> {
    const snapshot = this.snapshot;
    const provider = this.provider;
    this.initializing = Boolean(snapshot.integration && provider);
    const work = (async () => {
      await this.retirement;
      if (snapshot.signal.aborted) return;
      if (!snapshot.integration || !provider) return;
      if (snapshot.integration.provider !== provider.name) throw new Error(UNAVAILABLE);
      let connection: ProfileSecretResolver;
      try {
        connection = await provider.factory(snapshot.integration, {
          profileName: snapshot.profileName!,
          generation: snapshot.generation,
          signal: snapshot.signal,
        });
      } catch (cause) {
        // A retired factory commonly rejects on abort. That cannot remove the
        // provider attachment or poison the replacement generation.
        if (snapshot.signal.aborted) return;
        const error = initializationFailure(cause);
        (this.options.runLog ?? Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info')))(
          Effect.logWarning('[po-profile] Provider initialization failed.', { reason: error.reason }),
        );
        throw error;
      }
      if (snapshot.signal.aborted || this.snapshot !== snapshot || this.disposed) {
        try {
          await connection.dispose();
        } catch {
          throw new Error('Profile provider disposal failed');
        }
        return;
      }
      this.connection = connection;
    })();
    this.transition = this.track(
      work.finally(() => {
        if (this.snapshot === snapshot) this.initializing = false;
      }),
    );
    return this.transition;
  }

  async select(
    profileName?: string,
    options?: { readonly force?: boolean; readonly capture?: ProfileRuntimeSelectCapture },
  ): Promise<void> {
    if (this.disposed) throw new Error(INVALIDATED);
    if (
      options?.force !== true &&
      this.snapshot.profileName === profileName &&
      !this.snapshot.signal.aborted &&
      (!this.snapshot.integration || !this.provider || this.connection || this.initializing)
    )
      return;
    this.invalidate();
    this.controller = new AbortController();
    // If reading/validation fails, leave the old generation aborted, never usable.
    this.snapshot = this.capture(profileName, this.snapshot.generation + 1, options?.capture);
    await this.initialize();
    this.publishIfReady(this.snapshot);
  }

  async ready(): Promise<void> {
    const snapshot = this.snapshot;
    await this.transition;
    if (this.disposed || snapshot.signal.aborted || this.snapshot !== snapshot) throw new Error(INVALIDATED);
    if (snapshot.integration && !this.connection) throw new Error(UNAVAILABLE);
  }

  async attachProvider(providerName: string, factory: ProfileProviderFactory): Promise<() => Promise<void>> {
    if (this.disposed || this.snapshot.signal.aborted) throw new Error(INVALIDATED);
    if (this.provider) throw new Error('Profile provider is already attached');
    if (this.snapshot.integration && this.snapshot.integration.provider !== providerName) throw new Error(UNAVAILABLE);
    const provider = { name: providerName, factory };
    this.provider = provider;
    try {
      await this.initialize();
      await this.ready();
      if (this.disposed || this.provider !== provider) throw new Error(INVALIDATED);
      this.publishIfReady(this.snapshot);
    } catch (cause) {
      if (this.provider === provider) this.provider = undefined;
      this.invalidate();
      throw initializationFailure(cause);
    }
    let detached = false;
    return async () => {
      if (detached || this.provider !== provider) return;
      detached = true;
      this.invalidate();
      this.provider = undefined;
      this.controller = new AbortController();
      this.snapshot = Object.freeze({
        ...this.snapshot,
        generation: this.snapshot.generation + 1,
        signal: this.controller.signal,
      });
      await this.retirement;
    };
  }

  resolveSecret(name: string, request: ProfileSecretRequest): Promise<string> {
    if (this.readCloudCredentials() || this.hostedCredentials) return this.resolveCloudSecret(name, request);
    return this.resolveReference(name, request.signal, (reference) => {
      if (!reference.purposes.includes('browser')) throw new Error('Profile secret alias is unavailable');
      if (!reference.allowedOrigins.includes(request.origin)) throw new Error('Profile secret origin is not allowed');
    });
  }

  resolveInputSecret(name: string, request: ProfileInputSecretRequest): Promise<string> {
    if (this.readCloudCredentials() || this.hostedCredentials)
      return Promise.reject(new Error('Profile secret input target is not allowed'));
    return this.resolveReference(name, request.signal, (reference) => {
      if (
        !reference.purposes.includes('input') ||
        !reference.allowedTargets ||
        !Object.hasOwn(reference.allowedTargets, request.surface) ||
        !reference.allowedTargets[request.surface]?.includes(request.target)
      ) {
        throw new Error('Profile secret input target is not allowed');
      }
    });
  }

  private async resolveCloudSecret(name: string, request: ProfileSecretRequest): Promise<string> {
    const snapshot = this.snapshot;
    try {
      const credentials = this.readCloudCredentials();
      if (!credentials || this.disposed || snapshot.signal.aborted || request.signal?.aborted)
        throw new Error(INVALIDATED);
      const value = await credentials.resolve(name, { purpose: 'browser', ...request });
      if (
        this.readCloudCredentials() !== credentials ||
        this.disposed ||
        snapshot !== this.snapshot ||
        snapshot.signal.aborted ||
        request.signal?.aborted ||
        !value
      )
        throw new Error(INVALIDATED);
      return value;
    } catch {
      throw new Error('Profile secret resolution failed');
    }
  }

  resolveProxySecret(signal?: AbortSignal): Promise<string> {
    if (this.readCloudCredentials() || this.hostedCredentials)
      return Promise.reject(new Error('Profile proxy is not configured'));
    const name = this.readSelection().browser?.proxySecret;
    if (name === undefined) return Promise.reject(new Error('Profile proxy is not configured'));
    return this.resolveReference(name, signal, (reference) => {
      if (!reference.purposes.includes('proxy')) throw new Error('Profile secret alias is unavailable');
    });
  }

  /** Refresh only value-free aliases, never the selected provider or browser identity. */
  private currentBinding(
    snapshot: ProfileRuntimeSnapshot,
    name: string,
    overlaySignal?: AbortSignal,
  ): ProfileIntegrationBinding | undefined {
    if (!snapshot.integration || snapshot.profileName === undefined) return undefined;
    let current: ProfileIntegrationBinding;
    try {
      current = (this.options.parseBinding ?? parseProfileBinding)(this.options.readBinding(snapshot.profileName));
    } catch {
      throw new Error(INVALIDATED);
    }
    const selected = snapshot.integration;
    if (
      current.provider !== selected.provider ||
      current.organizationId !== selected.organizationId ||
      current.mailboxId !== selected.mailboxId ||
      current.credentialRef !== selected.credentialRef
    )
      throw new Error(INVALIDATED);
    if (overlaySignal) {
      try {
        return this.overlay!.binding(snapshot, current, name, overlaySignal);
      } catch {
        throw new Error(INVALIDATED);
      }
    }
    return current;
  }

  private async resolveReference(
    name: string,
    requestSignal: AbortSignal | undefined,
    authorize: (reference: ProfileSecretReference | ProfileVaultSecretReference) => void,
  ): Promise<string> {
    // Do not await ready here: a provider factory invoking this callback would
    // otherwise wait for itself. Browser creation may retain, but not invoke it.
    if (this.initializing) throw new Error('Profile secrets are unavailable during provider initialization');
    const overlaySignal = this.overlay?.aliasSignal(name);
    await this.ready();
    const snapshot = this.snapshot;
    const connection = this.connection;
    if (overlaySignal !== this.overlay?.aliasSignal(name)) throw new Error(INVALIDATED);
    const current = this.currentBinding(snapshot, name, overlaySignal);
    const vaultReference =
      snapshot.secrets && Object.hasOwn(snapshot.secrets, name) ? snapshot.secrets[name] : undefined;
    const providerReference =
      current?.secrets && Object.hasOwn(current.secrets, name) ? current.secrets[name] : undefined;
    if (vaultReference && providerReference) throw new Error('Profile secret aliases must be unique');
    const signals = [snapshot.signal];
    if (requestSignal) signals.push(requestSignal);
    if (overlaySignal) signals.push(overlaySignal);
    const signal = signals.length === 1 ? snapshot.signal : AbortSignal.any(signals);
    // Profile aliases win; otherwise a secret saved from the composer, under its own allowlist.
    const saved = vaultReference || providerReference ? undefined : await this.savedSecret(name, signal);
    if (signal.aborted || this.snapshot !== snapshot || this.connection !== connection) throw new Error(INVALIDATED);
    const reference = vaultReference ?? providerReference ?? saved?.reference;
    if (!reference) throw new Error('Profile secret alias is unavailable');
    authorize(reference);
    if (signal.aborted || this.snapshot !== snapshot || this.connection !== connection) throw new Error(INVALIDATED);
    let value: string;
    try {
      if (saved) {
        value = saved.value as string;
      } else if (vaultReference) {
        if (!this.options.readVault) throw new Error('Vault unavailable');
        const { namespace, key, field } = vaultReference.vault;
        const entry = await this.options.readVault(namespace, key, signal);
        const selected =
          field === undefined
            ? entry
            : typeof entry === 'object' && entry !== null && !Array.isArray(entry) && Object.hasOwn(entry, field)
              ? (entry as Record<string, unknown>)[field]
              : undefined;
        if (typeof selected !== 'string') throw new Error('Vault field unavailable');
        value = selected;
      } else {
        if (!connection || !providerReference) throw new Error('Provider unavailable');
        value = await connection.resolveSecret(providerReference, signal);
      }
    } catch {
      // Provider failures must not leak API responses, credential fields or secrets.
      throw new Error('Profile secret resolution failed');
    }
    if (signal.aborted || this.snapshot !== snapshot || this.connection !== connection) throw new Error(INVALIDATED);
    if (
      overlaySignal !== this.overlay?.aliasSignal(name) ||
      JSON.stringify(this.currentBinding(snapshot, name, overlaySignal)?.secrets[name]) !==
        JSON.stringify(providerReference)
    ) {
      throw new Error(INVALIDATED);
    }
    if (typeof value !== 'string' || value.length === 0) throw new Error('Profile secret field is unavailable');
    return value;
  }

  /** `secrets/<name>` as `{value, purposes, allowedOrigins?, allowedTargets?}`, checked like a profile alias. */
  private async savedSecret(
    name: string,
    signal: AbortSignal,
  ): Promise<{ reference: ProfileVaultSecretReference; value: unknown } | undefined> {
    if (!this.options.readVault || !ALIAS_PATTERN.test(name)) return undefined;
    try {
      const entry = await this.options.readVault(VAULT_SECRETS_NAMESPACE, name, signal);
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
      const { value, ...delivery } = entry as Record<string, unknown>;
      const vault = { namespace: VAULT_SECRETS_NAMESPACE, key: name, field: 'value' };
      const reference = parseProfileVaultSecrets({ [name]: { ...delivery, vault } }, 'Saved secret')[name];
      return reference && { reference, value };
    } catch {
      return undefined;
    }
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.overlay?.dispose();
    this.invalidate();
    this.listeners.clear();
    this.provider = undefined;
    this.disposal = (async () => {
      const results = await Promise.allSettled([...this.pending, this.retirement]);
      if (results.some((result) => result.status === 'rejected')) throw new Error('Profile runtime disposal failed');
    })();
    return this.disposal;
  }
}

export function createSessionProfileRuntime(options: ProfileRuntimeOptions) {
  return new SessionProfileRuntime(options);
}

export function createProfileRuntime(options: ProfileRuntimeOptions): ProfileRuntime {
  return new SessionProfileRuntime(options);
}

/** Bound per session by whoever owns the session's profile runtime, before dependent integration tools. */
export const PROFILE_RUNTIME_CONTRACT = defineServiceContract<ProfileRuntime>()(PROFILE_RUNTIME_SERVICE, {
  scope: 'session',
  description: 'The session profile runtime: active profile settings, integration bindings and secret resolution.',
});
