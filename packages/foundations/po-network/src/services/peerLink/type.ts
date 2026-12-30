import type { RosterPeerLinks } from '@agimon-ai/po-mesh/rosterPeerLink';

export interface PeerLinkInvite {
  readonly inviteId: string;
  readonly hostId: string;
  readonly url: string;
  readonly ecdhPublicKey: string;
  readonly expiresAt: number;
}

export interface PeerLinkControl {
  /** Account links never inherit session invitation permissions. */
  readonly network?: RosterPeerLinks;
  prepare(): Promise<PeerLinkInvite>;
  accept(invite: PeerLinkInvite): Promise<void>;
  unlink(hostId: string): Promise<void>;
  hint(hostId: string, url: string): Promise<boolean>;
  announce(): Promise<void>;
  /** Invites every same-owner computer on the account roster that is not linked yet. */
  auto(): Promise<void>;
  control(request: Request, body: string): Promise<Response>;
  close(): void;
}
