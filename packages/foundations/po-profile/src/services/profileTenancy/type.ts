import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';
import type { Static } from 'typebox';

import type { OrgProfileUseSchema } from '../../schemas/apiContracts';
import type { ManagementProfileSession, ProfileTenantScope } from '../../types/profileManagement';
import type { LaunchProfileItem } from '../launchProfiles/type';
import type { ProfileAdminLogRecord } from '../profileAdmin/type';

/** One verified caller's profile homes on a hosted service. Each folder is a home the profile loaders read. */
export interface ProfileTenantFolders {
  /** The caller's own private profiles, named from their verified identity, never from request input. */
  readonly member: string;
  /** The org's shared profiles, absent unless the caller belongs to the org now. Owners and admins edit them. */
  readonly org?: { readonly home: string; readonly editable: boolean };
}

/** `po/profile-tenancy`, bound by a hosted service. A computer binds nothing and keeps its host profiles. */
export interface ProfileTenancy {
  /** Shared pins need current membership, not authority to open a private home. */
  orgHome?(person: PoSessionStarter, signal: AbortSignal): Promise<string | undefined>;
  /** Undefined for a caller the service knows by no name: it gets no profiles at all, never the host's own. */
  folders(person: PoSessionStarter | undefined, signal: AbortSignal): Promise<ProfileTenantFolders | undefined>;
}

export interface TenantProfilesOptions {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** The serving host's lifetime. */
  readonly signal: AbortSignal;
  readonly invocation?: typeof PoInvocation.Service;
  readonly log?: (record: ProfileAdminLogRecord) => void;
  /** Durable sessions visible to this verified caller, not the host's open-session activity. */
  readonly sessions?: (
    actor: PoSessionStarter,
    profile: TenantProfileRef,
    signal: AbortSignal,
  ) => Promise<readonly ManagementProfileSession[]>;
  /** False only when the authoritative org directory proves the exact session no longer exists. */
  readonly orgSessionExists?: (org: string, workspaceId: string, sessionId: string) => Promise<boolean>;
  /** Rechecks the exact directory choice under the write queue before a binding returns or commits a pin. */
  readonly orgProfileForSession?: (org: string, workspaceId: string, sessionId: string) => Promise<string | undefined>;
}

export type OrgProfileUse = Static<typeof OrgProfileUseSchema>;
export type OrgProfilePin = OrgProfileUse['pin'];
/** Omitted for initial pinning. Inheritance copies the expected committed source version, never the current catalog. */
export type OrgProfilePinAction =
  | 'read'
  | { readonly refreshFrom: number }
  | { readonly inheritFrom: { readonly workspaceId: string; readonly sessionId: string; readonly version: number } };

export type TenantProfileRef = { readonly scope: ProfileTenantScope; readonly id: string };
export type TenantLaunchProfile = Pick<LaunchProfileItem, 'identity'> & { readonly ref: TenantProfileRef };
/**
 * A member's own private persona for one session they started. Never pinned: there is no org revision to bind, so an
 * edit applies on the next turn. Only its starter can read it.
 */
export type MemberProfilePersona = Pick<OrgProfilePin, 'personaPrompt' | 'identity'> & {
  readonly ref: { readonly scope: 'member'; readonly id: string };
};
/** Management and binding-only admission share one owner write queue per profile home. */
export interface TenantProfiles {
  serve(request: Request, pathname: string): Promise<Response>;
  /** Binding-only, permission-filtered display data. This is not authorization to start named execution. */
  launchCatalog(actor: PoSessionStarter): Promise<readonly TenantLaunchProfile[]>;
  /** Resolves a future launch without writing a row or granting runtime access. */
  resolveLaunch(actor: PoSessionStarter, explicit?: TenantProfileRef | null): Promise<TenantProfileRef | null>;
  previewLaunch(
    actor: PoSessionStarter,
    explicit?: TenantProfileRef | null,
  ): Promise<{ profile: TenantProfileRef | null; version?: number }>;
  /** The binding supplies the verified actor and an admitted directory session's org ref. */
  pinOrg(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
    name: string,
    action?: OrgProfilePinAction,
  ): Promise<OrgProfilePin>;
  /** Binding-only: the verified actor's own private persona. The binding first checks the actor started the session. */
  readMember(actor: PoSessionStarter, id: string): Promise<MemberProfilePersona>;
}
