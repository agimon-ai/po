import type { EnvironmentGrant } from '../services/environmentGrants';
import type { SettingDeclaration, SettingState } from './environmentContract';

type Declaration = SettingDeclaration & { caller: string };
export interface EnvironmentVariables {
  revision: number;
  variables: { name: string; value: string }[];
}
export interface EnvironmentAdministration {
  viewVariables: EnvironmentVariables;
  writeVariables: EnvironmentVariables;
  listGrants: { grants: EnvironmentGrant[] };
  revokeGrant: EnvironmentGrant;
  listDeclarations: { declarations: readonly Declaration[] };
  viewSettings: { settings: (Declaration & SettingState)[] };
  writeSetting: SettingState;
  resetSetting: SettingState;
}

/** One environment as Settings and the session menu show it. */
export interface EnvironmentSettingsProfile {
  id: string;
  key: string;
  label: string;
}

/** The catalog and the default, for Settings. Send `revision` back with every change. */
export interface EnvironmentSettings {
  revision: number;
  defaultId: string;
  profiles: EnvironmentSettingsProfile[];
}

/** One session's environment, carried on the `environment_session` hub channel. */
export interface EnvironmentSessionView {
  recoveryScope?: string;
  /** Absent until the hub has read the database for this session. */
  active?: EnvironmentSettingsProfile;
  source?: 'default' | 'session';
  /** Send it back with a switch, so a stale dialog cannot overwrite a newer pick. */
  generation?: number;
  default?: EnvironmentSettingsProfile;
  profiles: EnvironmentSettingsProfile[];
  /** True while the hub writes a switch for this session. */
  pending?: boolean;
  /** The last refusal, in words a person can act on. */
  error?: string;
}

/** What the session menu asks the hub to do. `profileId: null` follows the default again. */
export interface EnvironmentSessionCommand {
  action: 'use';
  profileId: string | null;
  expectedGeneration: number;
}

export const ENVIRONMENT_SESSION_CHANNEL = 'environment_session';

/** Recheck permission and match sessionId to the mount for both switch and reconciliation. */
export interface EnvironmentSwitchRead {
  sessionId: string;
  requestId: string;
}

export interface EnvironmentSwitchRequest extends EnvironmentSwitchRead {
  /** null follows the host; a concrete ID always pins, even when it matches the host. */
  profileId: string | null;
  expectedGeneration: number;
}

export const ENVIRONMENT_SWITCH_ERRORS = ['busy', 'stale', 'forbidden', 'unavailable', 'pending', 'notFound'] as const;

export type EnvironmentSwitchResult = EnvironmentSwitchRead &
  (
    | { ok: true; profileId: string | null; generation: number }
    | { ok: false; error: (typeof ENVIRONMENT_SWITCH_ERRORS)[number] }
  );

export const ACCOUNT_CHANGES = ['same', 'different', 'added', 'removed', 'unknown'] as const;
export interface AccountChange {
  name: string;
  change: (typeof ACCOUNT_CHANGES)[number];
  inherited: boolean;
}
