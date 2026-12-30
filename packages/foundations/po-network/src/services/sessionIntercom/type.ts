import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type {
  PoSessionDeliveryMetadata,
  PoSessionDeliveryService,
  PoSessionInboxEntry,
  PoSessionOutboxEntry,
} from '@agimon-ai/po-session';

import type { DiscoveredSession, SessionDirectory } from '../sessionDirectory';
import type { SessionGroupStore } from '../sessionGroups';

export const PO_SESSION_INTERCOM_SERVICE = 'po/session-intercom';

export type SessionReportStatus = 'done' | 'blocked' | 'failed';

export interface SessionIntercomMessage {
  readonly deliveryId: string;
  readonly sourceReference: string;
  readonly targetReference: string;
  readonly groupId: string;
  readonly correlationId?: string;
  readonly text: string;
  readonly reportStatus?: SessionReportStatus;
  readonly state: PoSessionInboxEntry['state'];
  readonly consumed: boolean;
}

export interface SessionIntercomSendRequest {
  readonly targetReference: string;
  readonly groupId: string;
  readonly text: string;
  readonly correlationId?: string;
  readonly deliveryId?: string;
}

export interface SessionIntercomOptions {
  readonly selfReference: string;
  readonly directory: SessionDirectory;
  readonly groups: SessionGroupStore;
  readonly delivery: PoSessionDeliveryService;
}

export interface SessionIntercom {
  discover(): Promise<readonly DiscoveredSession[]>;
  send(request: SessionIntercomSendRequest): Promise<{ deliveryId: string }>;
  report(
    request: SessionIntercomSendRequest & { readonly status: SessionReportStatus },
  ): Promise<{ deliveryId: string }>;
  messages(): Promise<readonly SessionIntercomMessage[]>;
  delivery(deliveryId: string): Promise<PoSessionOutboxEntry | undefined>;
}

export interface SessionGroupDeliveryAuthorizationOptions {
  readonly selfReference: string;
  readonly groups: SessionGroupStore;
  readonly peerReference: (peerKey: string) => string | undefined;
  readonly fallback?: (peerKey: string, metadata: PoSessionDeliveryMetadata | undefined) => boolean | Promise<boolean>;
}

export const PO_SESSION_INTERCOM_CONTRACT = defineServiceContract<SessionIntercom>()('po/session-intercom', {
  scope: 'session',
  description: 'Session intercom: discover and message sessions in shared groups across linked hosts.',
});
