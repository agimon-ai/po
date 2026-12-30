import type { PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ObserveNetworkSend, SessionOperations } from '../sessionsNamespace/type';

/** Read-only projection from the active Voice owner. No device, lease or command authority. */
export interface NetworkVoiceCatalog {
  read(): readonly { name: string; target: number; revision: string }[];
}

export const PO_NETWORK_VOICE_CATALOG = defineServiceContract<NetworkVoiceCatalog>()('po/network-voice-catalog', {
  scope: 'session',
  description: 'Discover destinations in the active session’s Voice transfer catalog.',
});

export interface NetworkNamespaceOptions {
  voiceCatalog?: () => NetworkVoiceCatalog | undefined;
  sessionId: string;
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  operations: SessionOperations;
  assertAvailable(): void;
  /** Present when this session owes its parent a terminal report. */
  terminal?: {
    readonly parentSessionId: string;
    /** Undefined when reporting is unavailable; the message then goes out as an ordinary send. */
    report(outcome: PoChildReportOutcome, text: string): Promise<{ duplicate: boolean } | undefined>;
  };
  /** A message reached `to`; if it is this session's child, that opens a new report episode. Never throws. */
  rearm?(to: string): void;
  /** Counts approval-gated sends; the operations count the rest. */
  observe?: ObserveNetworkSend;
}
