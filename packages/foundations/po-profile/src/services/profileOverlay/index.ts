import { parseProfileBinding, type ProfileIntegrationBinding } from '@agimon-ai/po-config/profiles';
import { Effect, Hash } from 'effect';

import type {
  ProfileEnrichmentContext,
  ProfileEnrichmentReason,
  ScopedProfileEnrichmentHook,
} from '../profileEnrichment';
import { jsonBytes, validatePatch } from '../profilePatches';
import type { ValidatedPatch } from '../profilePatches/type';
import type { ProfileRuntimeOptions, ProfileRuntimeSnapshot, ProfileSecretResolver } from '../profileRuntime/type';
import type { ActiveOverlay, OverlayFlight, ProfileOverlayOptions } from './type';

function identity(binding: ProfileIntegrationBinding) {
  const { provider, organizationId, mailboxId, credentialRef } = binding;
  return Object.freeze({ provider, organizationId, mailboxId, credentialRef });
}

/** Keep canonical facts as well as the hash: a hash collision cannot authorize a read. */
function fingerprint(
  base: ProfileRuntimeSnapshot,
  binding: ProfileIntegrationBinding | undefined,
  workspaceId: string,
) {
  const facts = JSON.stringify([
    workspaceId,
    base.profileName,
    binding && identity(binding),
    binding?.browser,
    Object.keys(binding?.secrets ?? {}).sort(),
    Object.keys(base.secrets ?? {}).sort(),
  ]);
  return [Hash.string(facts), facts];
}

async function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

/** Optional session state. Base admission, ownership and provider life never depend on this object. */
export class ProfileOverlay {
  private epoch = 0;
  private sourceRevision = 0;
  private active?: ActiveOverlay;
  private flight?: OverlayFlight;
  private readonly unsubscribe: () => void;
  private readonly reported = new Set<string>();

  constructor(
    private readonly config: ProfileOverlayOptions,
    private readonly options: ProfileRuntimeOptions,
  ) {
    this.unsubscribe = config.view.subscribe(() => this.invalidate());
  }

  invalidate(sourceChanged = false): void {
    if (sourceChanged) this.sourceRevision++;
    this.epoch++;
    const { flight, active } = this;
    this.flight = undefined;
    this.active = undefined;
    this.reported.clear();
    flight?.controller.abort();
    active?.controller.abort();
  }

  dispose(): void {
    this.unsubscribe();
    this.invalidate();
  }

  read(base: ProfileRuntimeSnapshot): ProfileRuntimeSnapshot {
    return this.active?.effective ?? base;
  }

  private revision() {
    return JSON.stringify([this.config.view.revision(), this.sourceRevision]);
  }

  private key(base: ProfileRuntimeSnapshot, binding = base.integration) {
    return JSON.stringify([base.generation, fingerprint(base, binding, this.config.workspaceId), this.revision()]);
  }

  private currentKey(base: ProfileRuntimeSnapshot) {
    const binding = this.options.readBinding(base.profileName!);
    const current = binding === undefined ? undefined : (this.options.parseBinding ?? parseProfileBinding)(binding);
    if (Boolean(current) !== Boolean(base.integration)) return undefined;
    return this.key(base, current);
  }

  private legacy(base: ProfileRuntimeSnapshot): ValidatedPatch | undefined {
    const selected = base.integration;
    if (!selected || selected.browser || Object.keys(selected.secrets).length) return undefined;
    const integration = this.config.readLegacy?.(base.profileName!);
    if (!integration?.browser || JSON.stringify(identity(integration)) !== JSON.stringify(identity(selected)))
      return undefined;
    if (Object.keys(integration.secrets).some((name) => Object.hasOwn(base.secrets ?? {}, name))) return undefined;
    // Only the old provider-owned source can supply this fallback, never a typed hook.
    return { browser: integration.browser, integration, aliases: integration.secrets };
  }

  aliasSignal(name: string): AbortSignal | undefined {
    const active = this.active;
    return active &&
      (Object.hasOwn(active.aliases, name) ||
        (active.effective.browserSignal && active.effective.browser?.proxySecret === name))
      ? active.controller.signal
      : undefined;
  }

  /** Check live metadata at both ends of a secret read, independently of selection signals. */
  binding(
    base: ProfileRuntimeSnapshot,
    current: ProfileIntegrationBinding,
    name: string,
    signal: AbortSignal,
  ): ProfileIntegrationBinding {
    const active = this.active;
    if (!active || signal.aborted || signal !== active.controller.signal || this.key(base, current) !== active.key)
      throw new Error('Profile operation was invalidated');
    const effective = active.effective.integration;
    if (!effective || (active.legacy && JSON.stringify(this.legacy(base)?.integration) !== JSON.stringify(effective)))
      throw new Error('Profile operation was invalidated');
    if (
      !Object.hasOwn(active.aliases, name) &&
      JSON.stringify(effective.secrets[name]) !== JSON.stringify(current.secrets[name])
    )
      throw new Error('Profile operation was invalidated');
    return effective;
  }

  async ensure(
    base: ProfileRuntimeSnapshot,
    connection: ProfileSecretResolver | undefined,
    stillApplied: () => boolean,
    reason: ProfileEnrichmentReason,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!base.profileName || !stillApplied()) return;
    const key = this.key(base);
    if (this.active?.key === key && Date.now() < this.active.retryAt) {
      if (this.currentKey(base) === key) return;
      this.invalidate();
      return;
    }
    if (this.flight && this.flight.key !== key) this.invalidate();
    if (!this.flight) {
      const epoch = this.epoch;
      const flight: OverlayFlight = { key, controller: new AbortController(), waiters: 0, work: Promise.resolve() };
      this.flight = flight;
      const current = () =>
        this.flight === flight && this.epoch === epoch && stillApplied() && !flight.controller.signal.aborted;
      flight.work = Promise.resolve()
        .then(async () => {
          if (!current()) return;
          const context: ProfileEnrichmentContext = Object.freeze({
            profileName: base.profileName!,
            workspaceId: this.config.workspaceId,
            sessionId: this.config.sessionId,
            baseGeneration: base.generation,
            reason,
            ...(base.integration ? { integration: identity(base.integration) } : {}),
          });
          const result = await this.collect(base, connection, context, flight.controller.signal);
          if (!current() || this.currentKey(base) !== key || !current()) return;
          const old = this.active;
          const { browser, integration, aliases } = result.bundle ?? {};
          const sameBundle =
            old?.key === key &&
            old.legacy === result.legacy &&
            JSON.stringify([browser, integration]) ===
              JSON.stringify([
                old.effective.browserSignal && old.effective.browser,
                old.effective.browserSignal && old.effective.integration,
              ]);
          const controller = sameBundle ? old.controller : new AbortController();
          const effective =
            browser || result.extensions
              ? Object.freeze({
                  ...base,
                  get credentialOrigins() {
                    return base.credentialOrigins;
                  },
                  ...(browser ? { browser, browserSignal: controller.signal } : {}),
                  ...(integration ? { integration } : {}),
                  ...(result.extensions ? { extensions: result.extensions } : {}),
                })
              : base;
          if (!current() || this.key(base) !== key) return;
          this.active = {
            key,
            revision: this.revision(),
            controller,
            effective,
            aliases: aliases ?? {},
            legacy: result.legacy,
            retryAt: result.failed ? Date.now() + (this.config.retryMs ?? 5000) : Infinity,
          };
          if (!sameBundle) old?.controller.abort();
        })
        .finally(() => {
          if (this.flight === flight) this.flight = undefined;
        });
    }
    const flight = this.flight;
    flight.waiters++;
    try {
      await (signal ? untilAbort(flight.work, signal) : flight.work);
    } finally {
      if (--flight.waiters === 0 && this.flight === flight) {
        this.flight = undefined;
        flight.controller.abort();
      }
    }
    signal?.throwIfAborted();
  }

  private async collect(
    base: ProfileRuntimeSnapshot,
    connection: ProfileSecretResolver | undefined,
    context: ProfileEnrichmentContext,
    signal: AbortSignal,
  ) {
    const hooks = this.config.view
      .snapshot()
      .filter((h) => h.provider === undefined || h.provider === base.integration?.provider);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.config.totalTimeoutMs ?? 2000);
    let failed = false;
    const report = (hook: Pick<ScopedProfileEnrichmentHook, 'id' | 'scope'>, start: number, outcome: string) => {
      if (signal.aborted) return;
      failed = true;
      const key = JSON.stringify([hook.scope, hook.id, outcome]);
      if (this.reported.has(key)) return;
      this.reported.add(key);
      this.options.runLog?.(
        Effect.logWarning('[po-profile] Optional enrichment skipped.', {
          hook: hook.id,
          scope: hook.scope,
          generation: base.generation,
          durationMs: Date.now() - start,
          outcome,
        }),
      );
    };
    const run = async (hook: ScopedProfileEnrichmentHook) => {
      const timeout = new AbortController();
      const stop = setTimeout(() => timeout.abort(), this.config.hookTimeoutMs ?? 1500);
      const request = AbortSignal.any([signal, deadline.signal, timeout.signal]);
      const start = Date.now();
      try {
        const work = async () => {
          request.throwIfAborted();
          const raw = await hook.enrich(context, request);
          request.throwIfAborted();
          if (raw === undefined) return undefined;
          return validatePatch(raw, base, hook.provider, connection, request);
        };
        return await untilAbort(work(), request);
      } catch {
        report(hook, start, request.aborted ? 'timeout' : 'rejected');
        return undefined;
      } finally {
        clearTimeout(stop);
      }
    };
    let patches;
    try {
      patches = await Promise.all(hooks.map(run));
    } finally {
      clearTimeout(timer);
    }
    let bundle: ValidatedPatch | undefined;
    let legacy = false;
    const metadata: Record<string, unknown> = Object.create(null);
    for (const [index, patch] of patches.entries()) {
      if (!bundle && patch?.browser) bundle = patch;
      if (patch?.extensions) {
        const hook = hooks[index]!;
        metadata[hook.id] = patch.extensions;
        if (jsonBytes(metadata) > 32768) {
          delete metadata[hook.id];
          report(hook, Date.now(), 'size');
        }
      }
    }
    if (!bundle && !signal.aborted) {
      try {
        bundle = this.legacy(base);
        legacy = Boolean(bundle);
      } catch {
        report({ id: 'legacy', scope: 'host' }, Date.now(), 'rejected');
      }
    }
    const extensions = Object.keys(metadata).length ? Object.freeze(metadata) : undefined;
    return { bundle, extensions, legacy, failed };
  }
}
