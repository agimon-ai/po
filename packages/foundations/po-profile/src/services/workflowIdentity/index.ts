import {
  buildPersonaPromptAsync,
  DEFAULT_PROFILE_IDENTITY_PROVIDER,
  loadProfilesAsync,
  type AgentProfile,
} from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import {
  parsePoWorkflowAllocation,
  PO_WORKFLOW_IDENTITY_CONTRACT,
  PoWorkflowIdentityDiscoverySchema,
  PoWorkflowIdentityRequirementsSchema,
  validatePoWorkflowAssignments,
  type PoWorkflowAllocatedProfile,
  type PoWorkflowAllocation,
  type PoWorkflowAllocationRequest,
  type PoWorkflowExpectedProvider,
  type PoWorkflowIdentityBinding,
  type PoWorkflowIdentityCandidate,
  type PoWorkflowIdentityDiscovery,
  type PoWorkflowIdentityRequest,
  type PoWorkflowIdentityRequirements,
  type PoWorkflowIdentityService,
} from '@agimon-ai/po-core/workflow';
import { Check } from 'typebox/value';

import { ProfileProviderCheckError } from '../../dataTypes/workflowIdentityErrors';
import {
  createProfileProviderChecks,
  PROFILE_PROVIDER_CHECK_CONTRACT,
  PROFILE_PROVIDER_CHECK_SERVICE,
} from './providerChecks';
import type { BindPoWorkflowIdentityOptions, PoWorkflowIdentityOptions } from './type';

const DEFAULT_RESOLVE_TIMEOUT_MS = 60_000;
const IDENTITY_SLUG_PATTERN = /^(?!(?:constructor|prototype|__proto__)$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const LEGACY_TEAM_UNSUPPORTED =
  'Po workflow identity requires explicit role allocations; legacy team resolution is not supported.';

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalValue(entry);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isDeepStrictEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        isDeepStrictEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

/** Names which evidence fields drifted, never secret or persona content. */
function allocationDrift(saved: PoWorkflowAllocation, current: PoWorkflowAllocation): string[] {
  const drift = isDeepStrictEqual(saved.scope, current.scope) ? [] : ['scope'];
  if (saved.profiles.length !== current.profiles.length) drift.push('profiles');
  for (const before of saved.profiles) {
    const after = current.profiles.find((profile) => profile.ref === before.ref);
    for (const key of ['profile', 'provider', 'contentDigest', 'policyDigest'] as const) {
      if (!after || !isDeepStrictEqual(before[key], after[key])) drift.push(key);
    }
  }
  return drift.length > 0 ? [...new Set(drift)] : ['allocation'];
}

function normalizedRoles(profile: AgentProfile): string[] {
  if (!Array.isArray(profile.roles)) return [];
  const unique = new Set<string>();
  for (const role of profile.roles) {
    if (typeof role === 'string' && IDENTITY_SLUG_PATTERN.test(role)) unique.add(role);
  }
  return [...unique].sort();
}

/**
 * Deterministic SHA-256 digest of a Po profile's content identity:
 * persona text + canonical roles + content metadata. Never includes secrets.
 */
export async function computeProfileContentDigest(profile: AgentProfile, personaText: string): Promise<string> {
  return sha256Hex(
    canonicalJson({
      version: 1,
      persona: personaText,
      roles: normalizedRoles(profile),
      content: profile.content ?? null,
    }),
  );
}

/**
 * Deterministic SHA-256 digest of a Po profile's policy boundary:
 * non-secret integration metadata + preset + domains + secret reference NAMES + optional provider check digest.
 * Never includes or returns secret values.
 */
export async function computeProfilePolicyDigest(profile: AgentProfile, providerDigest?: string): Promise<string> {
  const integration =
    profile.integration === undefined
      ? null
      : {
          provider: profile.integration.provider,
          organizationId: profile.integration.organizationId,
          mailboxId: profile.integration.mailboxId,
          credentialRef: profile.integration.credentialRef,
          browserResources: [...(profile.integration.browserResources ?? [])].sort(),
          browser: profile.integration.browser ?? null,
          secretRefNames: Object.keys(profile.integration.secrets).sort(),
        };
  const vaultSecretNames = Object.keys(profile.secrets ?? {}).sort();
  return sha256Hex(
    canonicalJson({
      version: 1,
      integration,
      preset: profile.preset ?? null,
      domains: [...(profile.domains ?? [])].sort(),
      vaultSecretNames,
      providerDigest: providerDigest ?? null,
    }),
  );
}

function expectedProviderFor(profile: AgentProfile, workspaceId: string, ref: string): PoWorkflowExpectedProvider {
  if (profile.integration !== undefined) {
    return {
      provider: profile.integration.provider,
      organizationId: profile.integration.organizationId,
      mailboxId: profile.integration.mailboxId,
      credentialRef: profile.integration.credentialRef,
    };
  }
  return {
    provider: 'po',
    organizationId: workspaceId,
    mailboxId: ref,
    credentialRef: `po:profile:${ref}`,
  };
}

function indexProfilesById(profiles: readonly AgentProfile[]): Map<string, AgentProfile> {
  const byId = new Map<string, AgentProfile>();
  for (const profile of profiles) {
    const id = profile.id?.trim();
    if (!id) continue;
    if (byId.has(id)) {
      throw new Error(`Duplicate Po profile id "${id}" detected; workflow identity requires unique profile ids.`);
    }
    byId.set(id, profile);
  }
  return byId;
}

/**
 * Po-owned implementation of PO_WORKFLOW_IDENTITY_CONTRACT over canonical Po profiles (ref = profile.id).
 * Invokes registered PROFILE_PROVIDER_CHECK_CONTRACT checkers only when profile.integration.provider is registered.
 */
export function createPoWorkflowIdentity(options: PoWorkflowIdentityOptions): PoWorkflowIdentityService {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;

  const currentContext = () => {
    options.signal.throwIfAborted();
    const workspace = options.workspaceId()?.trim();
    if (!workspace) {
      throw new Error('Po workflow identity requires an admitted workspaceId.');
    }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
    return { workspace, signal };
  };

  const assertContextUnchanged = (workspace: string, signal: AbortSignal): void => {
    signal.throwIfAborted();
    if (options.workspaceId()?.trim() !== workspace) {
      throw new Error('Po workflow identity workspace context changed.');
    }
  };

  const readCatalog = async (signal: AbortSignal): Promise<readonly AgentProfile[]> => {
    if (options.loadProfiles !== undefined) return options.loadProfiles(signal);
    if (options.fs === undefined || !options.path || !options.repoRoot || !options.homeDirectory) {
      throw new Error('Po workflow identity requires a filesystem, path, repoRoot and admitted homeDirectory.');
    }
    return loadProfilesAsync(
      options.fs,
      options.repoRoot,
      withAbortSignal(signal, BACKGROUND_CONTEXT),
      options.homeDirectory,
      options.environment,
      options.path,
    );
  };

  const readPersonaText = async (profile: AgentProfile, signal: AbortSignal): Promise<string> => {
    let text: string | undefined;
    if (options.readPersona !== undefined) {
      text = await options.readPersona(profile, signal);
    } else if (profile.personaPrompt !== undefined) {
      text = profile.personaPrompt;
    } else if (options.fs !== undefined && options.path !== undefined) {
      text = await buildPersonaPromptAsync(
        options.fs,
        profile.personaRoot,
        profile.persona,
        withAbortSignal(signal, BACKGROUND_CONTEXT),
        options.path,
        profile.instructions,
      );
    }
    if (!text?.trim()) {
      throw new Error(`Profile "${profile.name}" has no readable persona text.`);
    }
    return text;
  };

  async function allocate(request: PoWorkflowAllocationRequest): Promise<PoWorkflowAllocation> {
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !['requirements', 'assignments'].includes(key)) ||
      validatePoWorkflowAssignments(request.requirements, request.assignments).length > 0
    ) {
      throw new Error('Po workflow role assignments are invalid.');
    }
    const input = structuredClone(request);
    const { workspace, signal } = currentContext();
    const profiles = await readCatalog(signal);
    assertContextUnchanged(workspace, signal);

    const byId = indexProfilesById(profiles);
    const rolesByRef = new Map<string, Set<string>>();
    for (const [role, ref] of Object.entries(input.assignments)) {
      const assigned = rolesByRef.get(ref) ?? new Set<string>();
      assigned.add(role);
      rolesByRef.set(ref, assigned);
    }

    const checks = options.providerChecks?.();
    const allocated: PoWorkflowAllocatedProfile[] = [];
    const sortedRefs = [...rolesByRef.keys()].sort();

    for (const ref of sortedRefs) {
      signal.throwIfAborted();
      const profile = byId.get(ref);
      if (profile === undefined) {
        throw new Error(`Assigned Po profile reference "${ref}" is not available.`);
      }
      const heldRoles = new Set(normalizedRoles(profile));
      const requiredForProfile = rolesByRef.get(ref) ?? new Set<string>();
      for (const role of requiredForProfile) {
        if (!heldRoles.has(role)) {
          throw new Error(`Po profile "${profile.name}" (${ref}) does not hold required role "${role}".`);
        }
      }

      const personaText = await readPersonaText(profile, signal);
      assertContextUnchanged(workspace, signal);

      let providerDigest: string | undefined;
      if (profile.integration !== undefined && checks?.get(profile.integration.provider) !== undefined) {
        const result = await checks.check(
          {
            provider: profile.integration.provider,
            organizationId: profile.integration.organizationId,
            mailboxId: profile.integration.mailboxId,
            credentialRef: profile.integration.credentialRef,
            secretNames: Object.keys(profile.integration.secrets).sort(),
          },
          signal,
        );
        assertContextUnchanged(workspace, signal);
        if (result !== undefined) {
          if (!result.ready) {
            throw new ProfileProviderCheckError({
              provider: profile.integration.provider,
              code: result.code,
              reason: result.reason,
              transient: result.transient,
            });
          }
          providerDigest = result.digest;
        }
      }

      const contentDigest = await computeProfileContentDigest(profile, personaText);
      const policyDigest = await computeProfilePolicyDigest(profile, providerDigest);
      allocated.push({
        ref,
        profile: profile.name,
        contentDigest,
        policyDigest,
        provider: expectedProviderFor(profile, workspace, ref),
      });
    }

    const scopeRevision = await sha256Hex(
      canonicalJson([
        'po:allocation:v1',
        workspace,
        allocated.map((entry) => [entry.ref, entry.profile, entry.contentDigest, entry.policyDigest, entry.provider]),
      ]),
    );
    const result = parsePoWorkflowAllocation({
      version: 1,
      requirements: input.requirements,
      scope: {
        workspaceId: workspace,
        revision: scopeRevision,
      },
      assignments: input.assignments,
      profiles: allocated,
    });
    assertContextUnchanged(workspace, signal);
    if (
      result.scope.workspaceId !== workspace ||
      !isDeepStrictEqual(result.requirements, input.requirements) ||
      !isDeepStrictEqual(result.assignments, input.assignments)
    ) {
      throw new Error('Po workflow allocation changed during admission.');
    }
    return result;
  }

  return {
    async discover(requirements: PoWorkflowIdentityRequirements): Promise<PoWorkflowIdentityDiscovery> {
      if (
        !Check(PoWorkflowIdentityRequirementsSchema, requirements) ||
        validatePoWorkflowAssignments(requirements, undefined).some((issue) => issue.code === 'invalid_requirements')
      ) {
        throw new Error('Po workflow role requirements are invalid.');
      }
      const { workspace, signal } = currentContext();
      const profiles = await readCatalog(signal);
      assertContextUnchanged(workspace, signal);

      const byId = indexProfilesById(profiles);
      const requiredRoles = new Set(requirements.roles);
      const candidates: PoWorkflowIdentityCandidate[] = [];
      for (const [ref, profile] of [...byId.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const roles = normalizedRoles(profile);
        if (requiredRoles.size > 0 && !roles.some((role) => requiredRoles.has(role))) continue;
        candidates.push({
          ref,
          label: profile.identity?.name?.trim() || profile.name,
          roles,
          voiceConfigured: Boolean(profile.voice?.voice?.trim() || profile.content?.videoVoice?.trim()),
        });
      }

      const scopeRevision = await sha256Hex(
        canonicalJson(['po:discovery:v1', workspace, candidates.map((candidate) => [candidate.ref, candidate.roles])]),
      );
      const discovery: PoWorkflowIdentityDiscovery = {
        scope: {
          workspaceId: workspace,
          revision: scopeRevision,
        },
        candidates,
      };
      if (!Check(PoWorkflowIdentityDiscoverySchema, discovery)) {
        throw new Error('Po workflow identity candidates unavailable.');
      }
      return structuredClone(discovery);
    },

    allocate,

    async revalidateAllocation(expected: PoWorkflowAllocation): Promise<PoWorkflowAllocation> {
      const saved = parsePoWorkflowAllocation(expected);
      const workspace = options.workspaceId()?.trim();
      if (!workspace || saved.scope.workspaceId !== workspace) {
        throw new Error('Po workflow allocation changed: workspace');
      }
      const current = await allocate({
        requirements: saved.requirements,
        assignments: saved.assignments,
      });
      if (!isDeepStrictEqual(current, saved)) {
        throw new Error(`Po workflow allocation changed: ${allocationDrift(saved, current).join(', ')}`);
      }
      return current;
    },

    async resolve(_request: PoWorkflowIdentityRequest): Promise<PoWorkflowIdentityBinding> {
      throw new Error(LEGACY_TEAM_UNSUPPORTED);
    },

    async revalidate(_binding: PoWorkflowIdentityBinding): Promise<PoWorkflowIdentityBinding> {
      throw new Error(LEGACY_TEAM_UNSUPPORTED);
    },
  };
}

/**
 * Conditionally binds PO_WORKFLOW_IDENTITY_CONTRACT on the session scope behind the reversible
 * profiles.identityProvider switch. When 'plugin' (the default), po-profile does not bind or override
 * any plugin provider and returns undefined.
 */
export async function bindPoWorkflowIdentity(
  options: BindPoWorkflowIdentityOptions,
): Promise<(() => void | Promise<void>) | undefined> {
  const effectiveProvider = options.identityProvider ?? DEFAULT_PROFILE_IDENTITY_PROVIDER;
  if (effectiveProvider !== 'po') return undefined;
  const service = createPoWorkflowIdentity(options);
  return options.scope.provide(PO_WORKFLOW_IDENTITY_CONTRACT, service);
}

export {
  createProfileProviderChecks,
  PO_WORKFLOW_IDENTITY_CONTRACT,
  PROFILE_PROVIDER_CHECK_CONTRACT,
  PROFILE_PROVIDER_CHECK_SERVICE,
};
export type { BindPoWorkflowIdentityOptions, PoWorkflowIdentityOptions };
