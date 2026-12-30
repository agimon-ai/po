import type { PoConfigContext } from '@agimon-ai/po-config';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { ProfileRuntimeSnapshot } from '@agimon-ai/po-profile';

import type { CalendarAssignment } from '../../types/calendar';

export interface CalendarSetupInput {
  runtime: ReturnType<NonNullable<PoHeadlessExecutionContext['readRuntimeSetup']>>;
  profile: Pick<ProfileRuntimeSnapshot, 'profileName' | 'env' | 'integration' | 'secrets'>;
  settings: Pick<PoConfigContext['settings'], 'modes' | 'profileMemory' | 'subagents'>;
}

export interface CalendarSetupResult {
  digest: string;
  portable: boolean;
  assignment: CalendarAssignment;
}
