import type { FederationGrant, FederationPrincipal } from '@agimon-ai/po-core';

import type { CalendarEvent } from '../../types/calendar';
import type { CalendarEventPage } from '../../types/calendarApi';
import type { CalendarScope } from '../calendarScope/type';
import type { CalendarStore } from '../calendarStore/type';

/** The only operations an owned-host pair grant can carry. Run now is never one of them. */
export const CALENDAR_HOST_PAIR_OPERATIONS = ['list', 'get', 'update', 'action'] as const;
export type CalendarHostPairOperation = (typeof CALENDAR_HOST_PAIR_OPERATIONS)[number];
export const CALENDAR_HOST_PAIR_ACTIONS = ['pause', 'resume', 'cancel'] as const;
export const CALENDAR_HOST_PAIR_PACKAGE = '@agimon-ai/po-calendar';
/** C5 operation names. A workspace grant (`calendar.workspace.*`, a workspace id) never matches. */
export const calendarHostPairGrantOperation = (operation: CalendarHostPairOperation) =>
  `calendar.host-pair.${operation}`;

/** One host in the pinned, signature-verified roster. */
export interface CalendarHostPairRosterHost {
  hostId: string;
  owner: FederationPrincipal;
  enrollmentGeneration?: number;
}

/** A stored C5 grant with what the host verified about it. Never trusted from a request. */
export interface CalendarHostPairGrant {
  payload: FederationGrant;
  /** True only when the owner's pinned device signed this exact grant. */
  ownerDeviceConsent: boolean;
  revoked: boolean;
}

/**
 * Host-bound facts and transport. The host binds this once; none of it is read from a request. Absent binding means
 * the pair feature is off, which is the default.
 */
export interface CalendarHostPairPorts {
  now(): number;
  self(): { hostId: string; owner: FederationPrincipal; enrollmentGeneration?: number } | undefined;
  /** The current pinned roster, or undefined when it is missing or unverified. `expiresAt` in ms. */
  roster(): Promise<{ hosts: CalendarHostPairRosterHost[]; expiresAt: number } | undefined>;
  /** Read again on every call so a revocation or replacement takes effect at once. */
  grant(pair: { callingHostId: string; targetHostId: string }): Promise<CalendarHostPairGrant | undefined>;
  /** Sends one admitted operation to a roster host. The route is fixed by the transport, never by the caller. */
  send(request: {
    targetHostId: string;
    grantId: string;
    operation: CalendarHostPairOperation;
    body: Record<string, unknown>;
  }): Promise<unknown>;
}

/** The host-verified sender of one received request. */
export interface CalendarHostPairCaller {
  principal: FederationPrincipal;
  hostId: string;
  enrollmentGeneration?: number;
  grantId: string;
}

export interface CalendarHostPairOptions {
  ports: CalendarHostPairPorts;
  store: Pick<CalendarStore, 'get'>;
  forOwner(this: void, owner: CalendarEvent['owner']): CalendarScope;
}

export interface CalendarHostPair {
  /** Same-owner roster hosts, other than this one, that hold a live Calendar pair grant from this host. */
  /** The sender methods take the principal of the live Home coordinator the session verified just now. */
  hosts(as: FederationPrincipal): Promise<{ hostId: string }[]>;
  list(as: FederationPrincipal, hostId: string, input: unknown): Promise<CalendarEventPage>;
  get(as: FederationPrincipal, hostId: string, id: string): Promise<CalendarEvent>;
  update(
    as: FederationPrincipal,
    hostId: string,
    id: string,
    patch: unknown,
    expectedRevision: number,
  ): Promise<CalendarEvent>;
  action(
    as: FederationPrincipal,
    hostId: string,
    id: string,
    action: (typeof CALENDAR_HOST_PAIR_ACTIONS)[number],
    expectedRevision: number,
  ): Promise<CalendarEvent>;
  /** Receiver: `caller` is stamped by the host after verifying the sender, never read from the body. */
  handle(caller: CalendarHostPairCaller, operation: string, body: unknown): Promise<unknown>;
}

export { PO_CALENDAR_HOST_PAIR_SERVICE } from '@agimon-ai/po-core';
