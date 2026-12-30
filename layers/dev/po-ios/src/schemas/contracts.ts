import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { IosPool } from '../services/devicePool/type';
import type { IosProfileRuntime } from '../services/iosNamespace/type';
import type { IosSettingsRuntime } from '../types/iosSettings';

/** Bound once at the global level; every session leases from the same pool. */
export const IOS_POOL_CONTRACT = defineServiceContract<IosPool>()('po/ios-pool', {
  scope: 'host',
  description: 'The shared iOS simulator and device pool every session leases from.',
});

export const IOS_SETTINGS_CONTRACT = defineServiceContract<IosSettingsRuntime>()('po/ios-settings', {
  scope: 'host',
  description: 'The iOS settings the running pool was activated with.',
});

/** The slice of po-profile's session runtime the ios namespace reads; resolved by name. */
export const IOS_PROFILE_RUNTIME_CONTRACT = defineServiceContract<IosProfileRuntime>()('po/profile-runtime', {
  scope: 'session',
  description: 'The session profile runtime, read by the ios namespace for profile-scoped settings.',
});
