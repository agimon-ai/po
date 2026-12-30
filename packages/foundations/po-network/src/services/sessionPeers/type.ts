import type { SessionPeer, SessionPeerConfig } from '../peerTransport';

export interface SessionPeers {
  current(): SessionPeerConfig | undefined;
  identity(): Promise<SessionPeerConfig>;
  link(peer: SessionPeer): Promise<void>;
  unlink(hostId: string, linkGeneration?: string): Promise<void>;
  rebind(hostId: string, url: string, urlGeneration: number): Promise<boolean>;
  announce(url: string): Promise<SessionPeerConfig>;
  subscribe(listener: () => void): () => void;
}
