import { defineServiceContract } from './serverScope';

/** Canonical key for the host-scoped profile launch grants service. */
export const PO_PROFILE_LAUNCH_GRANTS_SERVICE = 'po/profile-launch-grants';

/** How a short-lived profile launch grant was authorized. */
export type PoProfileLaunchGrantSource = 'package-config' | 'workflow-admission';

/** Owner-written per-package rule in profiles.yaml launchGrants. */
export interface PoProfileLaunchGrantRule {
  readonly profiles: readonly string[] | `roles:${string}`;
}

/** Mapping of package name to its owner-approved launch grant rule. */
export type PoProfileLaunchGrantRuleMap = Readonly<Record<string, PoProfileLaunchGrantRule>>;

/** Request to mint a short-lived grant from owner-written launchGrants in profiles.yaml. */
export interface PoPackageProfileGrantRequest {
  readonly packageName: string;
  readonly profile: string;
  readonly cwd: string;
  readonly parentSessionId?: string;
  readonly ttlMs?: number;
}

/** Request to mint a short-lived grant from an admitted workflow JobIdentityGrant. */
export interface PoWorkflowProfileGrantRequest {
  readonly profile: string;
  readonly parentSessionId: string;
  readonly packageName?: string;
  readonly runId?: string;
  readonly job?: string;
  readonly ttlMs?: number;
}

/** Opaque short-lived grant minted for launching one pinned foreign profile. */
export interface PoIssuedProfileGrant {
  readonly token: string;
  readonly profile: string;
  readonly source: PoProfileLaunchGrantSource;
  readonly packageName: string;
  readonly parentSessionId?: string;
  readonly expiresAt: number;
}

/** Verification input checked by exposeSessionService.create before launching a foreign profile. */
export interface PoVerifyProfileGrantRequest {
  readonly token: string;
  readonly profile: string;
  readonly parentSessionId?: string;
  readonly packageName?: string;
  readonly consume?: boolean;
}

/** Why a profile launch grant was rejected. */
export type PoProfileGrantRefusalReason =
  | 'missing'
  | 'unknown'
  | 'expired'
  | 'profile_mismatch'
  | 'session_mismatch'
  | 'package_mismatch'
  | 'revoked';

/** Result of verifying an opaque profile launch grant. */
export type PoProfileGrantVerification =
  | { readonly valid: true; readonly grant: Omit<PoIssuedProfileGrant, 'token'> }
  | { readonly valid: false; readonly reason: PoProfileGrantRefusalReason };

/** Host-scoped service issuing and verifying short-lived opaque profile launch grants. */
export interface PoProfileLaunchGrantsService {
  issueForPackage(request: PoPackageProfileGrantRequest): Promise<PoIssuedProfileGrant>;
  issueForWorkflow(request: PoWorkflowProfileGrantRequest): PoIssuedProfileGrant;
  verify(request: PoVerifyProfileGrantRequest): PoProfileGrantVerification;
  revoke(token: string): void;
}

export const PO_PROFILE_LAUNCH_GRANTS_CONTRACT = defineServiceContract<PoProfileLaunchGrantsService>()(
  PO_PROFILE_LAUNCH_GRANTS_SERVICE,
  {
    scope: 'host',
    description:
      'Issue and verify short-lived opaque grants authorizing package callers and workflow admissions to launch a foreign profile.',
  },
);

/** Exact environment keys a package caller may never inject into a child session. */
export const PACKAGE_SESSION_ENV_DENYLIST: ReadonlySet<string> = new Set([
  'PO_STATE',
  'PO_ROOT',
  'PO_PRESET',
  'PO_TEMP_DIR',
  'PO_DOMAINS',
  'PO_LAYERS',
  'PO_MODES',
  'PO_PROFILE',
  'PO_PERSONA_FILE',
  'PO_CHECKOUT_ROOT',
  'PO_HOME',
  'PO_ENVIRONMENT',
  'PO_ENVIRONMENT_RESET_HARNESS',
  'PO_CHILD_EXTENSIONS',
  'PO_SESSION_TEMP_DIR',
  'PO_SESSION_ARTIFACT_DIR',
  'PO_SESSION_MEMBER',
  'PI_CODING_AGENT_DIR',
  'PI_SUBAGENT_EXTRA_AGENT_DIRS',
  'PI_SUBAGENT_EXTRA_SKILL_DIRS',
  'HOME',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
]);

const DENIED_ENV_PREFIXES = [
  'PO_HUB_',
  'PO_INTERNAL_',
  'PO_SESSION_',
  'PO_VAULT_',
  'PO_AUTH_',
  'PO_TOKEN',
  'PI_CODING_AGENT_',
] as const;

const DENIED_ENV_SUFFIXES = [
  '_TOKEN',
  '_SECRET',
  '_API_KEY',
  '_PASSWORD',
  '_PRIVATE_KEY',
  '_CREDENTIAL',
  '_CREDENTIALS',
] as const;

/** True when a package-supplied environment variable key belongs to the harness or token denylist. */
export function isDeniedPackageSessionEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (upper === '') return true;
  if (PACKAGE_SESSION_ENV_DENYLIST.has(upper)) return true;
  if (DENIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (DENIED_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return true;
  return false;
}

/** Returns a fresh environment record with denied harness and token keys removed. */
export function filterPackageSessionEnvironment(
  environment: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (environment === undefined) return undefined;
  const filtered: Record<string, string> = {};
  let kept = false;
  for (const [key, value] of Object.entries(environment)) {
    if (isDeniedPackageSessionEnvKey(key)) continue;
    filtered[key] = value;
    kept = true;
  }
  return kept ? filtered : undefined;
}
