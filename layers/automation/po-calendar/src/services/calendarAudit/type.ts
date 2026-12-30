import type { CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';

import type { CalendarEvent } from '../../types/calendar';

export const CALENDAR_AUDIT_KIND = 'calendar.event';
export const CALENDAR_AUDIT_PRODUCER = 'po-calendar';

export type CalendarAuditAction = 'create' | 'update' | 'delete' | 'cancel';

export interface CalendarAuditCommit {
  readonly action: CalendarAuditAction;
  readonly event: CalendarEvent;
  readonly previous?: CalendarEvent;
}

export type CalendarAuditRecorder = (mutation: CommittedAuditMutation) => Promise<void>;

export interface CalendarAuditResourceProviderOptions {
  readonly getEvent: (id: string) => Promise<CalendarEvent | undefined>;
  readonly canReadEvent: (event: CalendarEvent) => Promise<boolean>;
}
