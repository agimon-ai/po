import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import {
  PROFILE_ENRICHMENT_HOST_HOOKS_SERVICE,
  PROFILE_ENRICHMENT_WORKSPACE_HOOKS_SERVICE,
  PROFILE_ENRICHMENT_SESSION_HOOKS_SERVICE,
} from '../../constants/profileEnrichment';
import type {
  ProfileEnrichmentFollowScope,
  ProfileEnrichmentHook,
  ProfileEnrichmentHookRegistration,
  ProfileEnrichmentHookRegistry,
  ProfileEnrichmentView,
  ScopedProfileEnrichmentHook,
} from './type';

export type {
  ProfileEnrichmentReason,
  ProfileEnrichmentIntegrationIdentity,
  ProfileEnrichmentContext,
  ProfileEnrichmentSecretReference,
  ProfileEnrichmentPatch,
  ProfileEnrichmentHook,
  ProfileEnrichmentHookRegistration,
  ProfileEnrichmentHookRegistry,
  ProfileEnrichmentFollowScope,
  ScopedProfileEnrichmentHook,
  ProfileEnrichmentView,
} from './type';

export const PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT = defineServiceContract<ProfileEnrichmentHookRegistry>()(
  PROFILE_ENRICHMENT_HOST_HOOKS_SERVICE,
  { scope: 'host', description: 'Optional profile enrichment hooks contributed at host scope.' },
);
export const PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT = defineServiceContract<ProfileEnrichmentHookRegistry>()(
  PROFILE_ENRICHMENT_WORKSPACE_HOOKS_SERVICE,
  { scope: 'workspace', description: 'Optional profile enrichment hooks contributed at workspace scope.' },
);
export const PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT = defineServiceContract<ProfileEnrichmentHookRegistry>()(
  PROFILE_ENRICHMENT_SESSION_HOOKS_SERVICE,
  { scope: 'session', description: 'Optional profile enrichment hooks contributed at session scope.' },
);
const contracts = {
  host: PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
  workspace: PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT,
  session: PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT,
};

export function followProfileEnrichmentHooks(
  scope: ProfileEnrichmentFollowScope,
  hook: ProfileEnrichmentHook,
): ProfileEnrichmentHookRegistration {
  let current: ProfileEnrichmentHookRegistration | undefined;
  const stop = scope.follow(contracts[scope.level], (registry) => {
    const registration = registry.register(hook);
    current = registration;
    return () => {
      if (current === registration) current = undefined;
      registration.dispose();
    };
  });
  return { dispose: stop, invalidate: () => current?.invalidate() };
}

function notifications() {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: () => {
      const pending = [...listeners];
      for (const listener of pending) {
        try {
          listener();
        } catch {
          // A failed consumer must not block other sessions or strand a registration.
        }
      }
    },
    clear() {
      listeners.clear();
    },
  };
}

function safeIdentifier(value: string): boolean {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value) &&
    value !== 'prototype' &&
    !Object.hasOwn(Object.prototype, value)
  );
}

export function createProfileEnrichmentHookRegistry(): ProfileEnrichmentHookRegistry {
  const hooks = new Map<string, ProfileEnrichmentHook>();
  const changes = notifications();
  let revision = 0;
  function changed() {
    revision++;
    changes.notify();
  }
  return {
    instanceId: crypto.randomUUID(),
    revision: () => revision,
    subscribe: changes.subscribe,
    snapshot: () => [...hooks.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id)),
    register(hook) {
      const { id, provider, order } = hook;
      if (
        !safeIdentifier(id) ||
        (provider !== undefined && !safeIdentifier(provider)) ||
        (order !== undefined && !Number.isFinite(order)) ||
        typeof hook.enrich !== 'function'
      )
        throw new TypeError('Invalid profile enrichment hook.');
      const captured = Object.freeze({
        id,
        ...(order === undefined ? {} : { order }),
        ...(provider === undefined ? {} : { provider }),
        enrich: hook.enrich.bind(hook),
      });
      if (hooks.has(id)) throw new Error('Duplicate profile enrichment hook: ' + id);
      hooks.set(id, captured);
      changed();
      let active = true;
      return {
        dispose() {
          if (!active) return;
          active = false;
          hooks.delete(id);
          changed();
        },
        invalidate() {
          if (active) changed();
        },
      };
    },
  };
}

export function createProfileEnrichmentView(scope: ProfileEnrichmentFollowScope): ProfileEnrichmentView {
  const levels = ['host', 'workspace', 'session'] as const;
  const registries = new Map<ProfileEnrichmentFollowScope['level'], ProfileEnrichmentHookRegistry>();
  const changes = notifications();
  const stops = levels.map((level) => {
    const stop = scope.follow(contracts[level], (registry) => {
      registries.set(level, registry);
      const unsubscribe = registry.subscribe(changes.notify);
      changes.notify();
      return () => {
        unsubscribe();
        if (registries.get(level) !== registry) return;
        registries.delete(level);
        changes.notify();
      };
    });
    return stop;
  });
  return {
    subscribe: changes.subscribe,
    revision: () =>
      JSON.stringify(
        levels.map((level) => {
          const registry = registries.get(level);
          return registry ? [registry.instanceId, registry.revision()] : null;
        }),
      ),
    snapshot() {
      const visible = new Map<string, ScopedProfileEnrichmentHook>();
      for (const level of [...levels].reverse()) {
        for (const hook of registries.get(level)?.snapshot() ?? []) {
          if (!visible.has(hook.id)) visible.set(hook.id, Object.freeze({ ...hook, scope: level }));
        }
      }
      return [...visible.values()];
    },
    dispose() {
      changes.clear();
      for (const stop of stops.splice(0)) stop();
    },
  };
}
