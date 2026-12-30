import {
  loadProfileManagementCatalogAsync,
  type AgentProfile,
  type ManagedProfile,
  type ProfileLaunchGrantRule,
  type ProfileManagementCatalog,
} from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import {
  PO_PROFILE_LAUNCH_GRANTS_CONTRACT,
  PO_PROFILE_LAUNCH_GRANTS_SERVICE,
  type PoIssuedProfileGrant,
  type PoPackageProfileGrantRequest,
  type PoProfileGrantVerification,
  type PoProfileLaunchGrantsService,
  type PoVerifyProfileGrantRequest,
  type PoWorkflowProfileGrantRequest,
} from '@agimon-ai/po-core/profileIdentity';

import type { ProfileLaunchGrantsOptions } from './type';

const DEFAULT_GRANT_TTL_MS = 60_000;
const MIN_GRANT_TTL_MS = 1_000;
const MAX_GRANT_TTL_MS = 300_000;
const MAX_REVOKED_TOKENS = 1_024;
const WORKFLOW_PACKAGE_NAME = '@agimon-ai/po-workflow';

interface StoredGrant {
  readonly profile: string;
  readonly source: PoIssuedProfileGrant['source'];
  readonly packageName: string;
  readonly parentSessionId?: string;
  readonly expiresAt: number;
}

function mintOpaqueToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `plg_${hex}`;
}

function profileRoles(profile: AgentProfile): readonly string[] {
  const declared = (profile as { readonly roles?: readonly string[] }).roles;
  if (Array.isArray(declared) && declared.length > 0) return declared;
  const legacyRole = profile.identity?.role?.trim();
  return legacyRole ? [legacyRole] : [];
}

function ruleMatchesProfile(rule: ProfileLaunchGrantRule | undefined, target: ManagedProfile): boolean {
  if (rule === undefined) return false;
  if (Array.isArray(rule.profiles)) {
    return rule.profiles.includes(target.profile.name);
  }
  if (typeof rule.profiles === 'string' && rule.profiles.startsWith('roles:')) {
    const requiredRole = rule.profiles.slice('roles:'.length);
    if (requiredRole === '') return false;
    return profileRoles(target.profile).includes(requiredRole);
  }
  return false;
}

function isAuthorizedByCatalog(
  catalog: ProfileManagementCatalog,
  packageName: string,
  target: ManagedProfile,
): boolean {
  const personalRule = catalog.launchGrants?.personal?.get(packageName);
  if (ruleMatchesProfile(personalRule, target)) return true;
  // Repository launchGrants may only authorize repository-origin profiles, never personal profiles.
  if (target.origin.layer === 'repository') {
    const repositoryRule = catalog.launchGrants?.repository?.get(packageName);
    if (ruleMatchesProfile(repositoryRule, target)) return true;
  }
  return false;
}

/**
 * Host-scoped profile launch grant service backed by owner-written launchGrants in profiles.yaml
 * and by workflow admission grants (JobIdentityGrant).
 */
export function createProfileLaunchGrants(options: ProfileLaunchGrantsOptions): PoProfileLaunchGrantsService {
  const now = options.now ?? (() => Date.now());
  const maxTtlMs = Math.max(MIN_GRANT_TTL_MS, options.maxTtlMs ?? MAX_GRANT_TTL_MS);
  const defaultTtlMs = Math.min(maxTtlMs, Math.max(MIN_GRANT_TTL_MS, options.defaultTtlMs ?? DEFAULT_GRANT_TTL_MS));
  const active = new Map<string, StoredGrant>();
  const revoked = new Set<string>();

  const clampTtl = (ttlMs: number | undefined): number => {
    if (ttlMs === undefined || !Number.isFinite(ttlMs)) return defaultTtlMs;
    return Math.min(maxTtlMs, Math.max(MIN_GRANT_TTL_MS, Math.floor(ttlMs)));
  };

  const pruneExpired = (timestamp: number): void => {
    for (const [token, grant] of active.entries()) {
      if (timestamp >= grant.expiresAt) active.delete(token);
    }
  };

  const resolveCatalog = async (cwd: string): Promise<ProfileManagementCatalog> => {
    if (options.loadCatalog !== undefined) return options.loadCatalog(cwd);
    if (options.fs === undefined || !options.path || !options.homeDirectory) {
      throw new Error('Profile launch grants require a filesystem, path and admitted home directory.');
    }
    const context = options.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    return loadProfileManagementCatalogAsync(
      options.fs,
      cwd,
      context,
      options.homeDirectory,
      options.environment,
      options.path,
    );
  };

  const mint = (entry: Omit<StoredGrant, 'expiresAt'>, ttlMs: number | undefined): PoIssuedProfileGrant => {
    const timestamp = now();
    pruneExpired(timestamp);
    const token = mintOpaqueToken();
    const expiresAt = timestamp + clampTtl(ttlMs);
    active.set(token, { ...entry, expiresAt });
    return {
      token,
      profile: entry.profile,
      source: entry.source,
      packageName: entry.packageName,
      ...(entry.parentSessionId === undefined ? {} : { parentSessionId: entry.parentSessionId }),
      expiresAt,
    };
  };

  return {
    async issueForPackage(request: PoPackageProfileGrantRequest): Promise<PoIssuedProfileGrant> {
      const packageName = request.packageName.trim();
      const profileName = request.profile.trim();
      if (packageName === '' || profileName === '') {
        throw new Error('Package profile launch grant requires non-empty packageName and profile.');
      }
      const catalog = await resolveCatalog(request.cwd);
      const target = catalog.profiles.find((entry) => entry.profile.name === profileName);
      if (target === undefined) {
        throw new Error(`Profile '${profileName}' is not declared in the profile catalog.`);
      }
      if (!isAuthorizedByCatalog(catalog, packageName, target)) {
        throw new Error(`Package '${packageName}' is not authorized to launch profile '${profileName}'.`);
      }
      return mint(
        {
          profile: profileName,
          source: 'package-config',
          packageName,
          ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }),
        },
        request.ttlMs,
      );
    },

    issueForWorkflow(request: PoWorkflowProfileGrantRequest): PoIssuedProfileGrant {
      const profileName = request.profile.trim();
      const parentSessionId = request.parentSessionId.trim();
      const packageName = (request.packageName ?? WORKFLOW_PACKAGE_NAME).trim();
      if (profileName === '' || parentSessionId === '' || packageName === '') {
        throw new Error('Workflow profile launch grant requires non-empty profile, parentSessionId, and packageName.');
      }
      return mint(
        {
          profile: profileName,
          source: 'workflow-admission',
          packageName,
          parentSessionId,
        },
        request.ttlMs,
      );
    },

    verify(request: PoVerifyProfileGrantRequest): PoProfileGrantVerification {
      const token = request.token?.trim() ?? '';
      if (token === '') return { valid: false, reason: 'missing' };
      if (revoked.has(token)) return { valid: false, reason: 'revoked' };
      const timestamp = now();
      const stored = active.get(token);
      if (stored === undefined) return { valid: false, reason: 'unknown' };
      if (timestamp >= stored.expiresAt) {
        active.delete(token);
        return { valid: false, reason: 'expired' };
      }
      if (stored.profile !== request.profile) {
        return { valid: false, reason: 'profile_mismatch' };
      }
      if (stored.parentSessionId !== undefined && request.parentSessionId !== stored.parentSessionId) {
        return { valid: false, reason: 'session_mismatch' };
      }
      if (request.packageName !== undefined && stored.packageName !== request.packageName) {
        return { valid: false, reason: 'package_mismatch' };
      }
      if (request.consume === true) active.delete(token);
      return {
        valid: true,
        grant: {
          profile: stored.profile,
          source: stored.source,
          packageName: stored.packageName,
          ...(stored.parentSessionId === undefined ? {} : { parentSessionId: stored.parentSessionId }),
          expiresAt: stored.expiresAt,
        },
      };
    },

    revoke(token: string): void {
      const trimmed = token.trim();
      if (trimmed === '') return;
      active.delete(trimmed);
      if (revoked.size >= MAX_REVOKED_TOKENS) {
        const oldest = revoked.values().next().value;
        if (oldest !== undefined) revoked.delete(oldest);
      }
      revoked.add(trimmed);
    },
  };
}

export { PO_PROFILE_LAUNCH_GRANTS_CONTRACT, PO_PROFILE_LAUNCH_GRANTS_SERVICE };
export type { ProfileLaunchGrantsOptions } from './type';
