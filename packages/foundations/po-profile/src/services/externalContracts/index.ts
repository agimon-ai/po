import type { IPoConfigService } from '@agimon-ai/po-config';
import { defineServiceContract, PO_CONFIG_SERVICE } from '@agimon-ai/po-core/serverPlugin';

import type { CalendarRootReader, WakeRootReader } from '../profileActivity/type';

/** Resolve external contracts by name to avoid circular dependencies. */
export const PROFILE_CALENDAR_ROOT_CONTRACT = defineServiceContract<CalendarRootReader>()('po/calendar-root', {
  scope: 'host',
  description: 'The part of the Calendar host root profile status reads (owned by po-calendar).',
});

export const PROFILE_WAKE_ROOT_CONTRACT = defineServiceContract<WakeRootReader>()('po/wake-root', {
  scope: 'host',
  description: 'The part of the Wake host root profile status reads (owned by po-wake).',
});

interface VaultRecord {
  readonly value: unknown;
  readonly revision: number;
  readonly updatedAt: number;
}

/** Only secret aliases in the session's authorized environment chain. */
export interface ProfileEnvironmentReader {
  get(namespace: string, key: string): Promise<VaultRecord | undefined>;
}

export const PROFILE_ENVIRONMENT_CONTRACT = defineServiceContract<ProfileEnvironmentReader>()(
  'po/environment-profile',
  {
    scope: 'session',
    description: 'Session-authorized profile secret lookup (owned by po-environment).',
  },
);

/** The applied agent profile as the vault reads it (mirrors po-vault's VaultSessionProfile). */
export interface ProfileVaultSessionProfile {
  current(): { readonly key: string; readonly verified: boolean } | undefined;
  subscribe(listener: () => void): () => void;
}

export const PROFILE_VAULT_SESSION_PROFILE_CONTRACT = defineServiceContract<ProfileVaultSessionProfile>()(
  'po/vault-session-profile',
  {
    scope: 'session',
    description: 'The applied agent profile that selects the profile vault layers (owned by po-profile).',
  },
);

/** Narrow effective environment selection read by profileSessionRoot. */
export interface ProfileEffectiveEnvironment {
  readonly profile: {
    readonly id: string;
  };
  readonly generation: number;
}

/** Narrow read-only session environment selection (owned by po-environment). */
export interface ProfileSessionEnvironmentReader {
  current(signal?: AbortSignal): Promise<ProfileEffectiveEnvironment>;
  subscribe(listener: () => void): () => void;
}

export const PROFILE_SESSION_ENVIRONMENT_CONTRACT = defineServiceContract<ProfileSessionEnvironmentReader>()(
  'po/environment',
  {
    scope: 'session',
    description: 'Read-only current session environment selection and invalidation hint (owned by po-environment).',
  },
);

/** The session's admitted Po configuration (owned by po-config). */
export const PROFILE_CONFIG_CONTRACT = defineServiceContract<IPoConfigService>()(PO_CONFIG_SERVICE, {
  scope: 'session',
  description: 'The Po configuration snapshot admitted for this session (owned by po-config).',
});
