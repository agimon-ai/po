import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';

import type { CalendarApprovalOptions } from '../calendarApproval/type';
import type { CalendarRoot } from '../calendarRoot/type';

export interface CalendarAdminOptions {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly agent: PoHeadlessHostService;
  readonly root: CalendarRoot;
  readonly creator?: import('../../types/calendar').CalendarCreatorSource;
  /** The person's zone, read when a call is admitted; absent when unknown. */
  personLocale?: CalendarApprovalOptions['personLocale'];
  translate?: CalendarApprovalOptions['translate'];
  personTimeZone(): string | undefined;
}
