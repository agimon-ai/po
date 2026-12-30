import type { PoSessionPeerDescription } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionDeliveryMetadata } from '@agimon-ai/po-session';
import type { Effect, Fiber } from 'effect';

import type { PeerHashCrypto } from '../peerTransport';
import type { SessionGroupStore } from '../sessionGroups';
import type { SessionPeers } from '../sessionPeers';

export interface SessionGroupAdvert {
  readonly reference: string;
  readonly name: string;
  readonly groups: readonly string[];
}

export interface SessionGroupBridge {
  readonly groups: SessionGroupStore;
  updateLocal(sessionId: string, name: string, groups: readonly string[]): Promise<void>;
  removeLocal(sessionId: string): Promise<void>;
  merge(hostId: string, value: unknown): Promise<boolean>;
  advert(): readonly SessionGroupAdvert[];
  peersFor(sessionId: string): readonly PoSessionPeerDescription[];
  sharedGroupIds(sessionId: string, target: string): readonly string[];
  metadataFor(sessionId: string, target: string): PoSessionDeliveryMetadata | undefined;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  close(): Promise<void>;
}

export interface SessionGroupBridgeOptions {
  readonly groups: SessionGroupStore;
  readonly peers: SessionPeers;
  readonly hostCrypto: PeerHashCrypto;
  readonly send: (hostId: string, advert: readonly SessionGroupAdvert[]) => Promise<void>;
  readonly scheduleRefresh?: (work: Effect.Effect<void>) => Fiber.Fiber<void>;
  readonly runAdvertPass?: (work: Effect.Effect<void>) => Promise<void>;
  readonly runMirrorWrite?: (work: Effect.Effect<void>) => Promise<void>;
  readonly onError: (error: unknown) => void;
}
