import type { CalendarFederationOperation } from '@agimon-ai/po-core';
import type { PoFederationCaller } from '@agimon-ai/po-core/packageApi';

import type { CalendarOwner } from '../../types/calendar';
import type { CalendarScope } from '../calendarScope/type';
import type { CalendarStore } from '../calendarStore/type';

export interface CalendarFederationOptions {
  store: CalendarStore;
  /** Only set by a host mount after checking the stamped caller's current org membership. */
  member?: boolean;
  forOwner(this: void, owner: CalendarOwner): CalendarScope;
}
export interface CalendarFederation {
  /** Caller is stamped by the host after C4/C5 verification, never read from request JSON. */
  handle(
    operation: CalendarFederationOperation | 'targets' | 'ask',
    owner: CalendarOwner,
    input: unknown,
    caller: PoFederationCaller,
  ): Promise<unknown>;
}
