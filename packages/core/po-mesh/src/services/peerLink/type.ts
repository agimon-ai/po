import { defineServiceContract, type PoServiceContractTag } from '@agimon-ai/po-contract/serverContract';
import type { WebSecurityCryptoInput } from '@agimon-ai/po-web-security/nodeSealedChannel';

export interface RosterLinkHost {
  hostId: string;
  publicKey: string;
}
export interface RosterLinkSnapshot {
  networkId: string;
  epoch: number;
  hosts: readonly RosterLinkHost[];
}
export interface RosterLinkProof {
  networkId: string;
  epoch: number;
  hostId: string;
  destinationHostId: string;
  publicKey: string;
  challenge: string;
  /** Response binds the requesting ephemeral key as well as its challenge. */
  echo: string;
  issuedAt: number;
  expiresAt: number;
}
export type SignedRosterLinkProof = import('@agimon-ai/po-web-security').SignedFederationEnvelope<
  RosterLinkProof,
  'po/host-request/v1'
>;
export type PortableSealedChannel = import('@agimon-ai/po-web-security/browser').SealedChannel;
export interface RosterChannelCrypto {
  (role: 'client' | 'host'): Promise<{
    publicKey: string;
    accept(peerPublicKey: string): Promise<PortableSealedChannel | undefined>;
  }>;
}
export interface RosterPeerChannel {
  readonly generation: string;
  /** Rechecks the live roster on every use; never falls back to plaintext. */
  seal: PortableSealedChannel['seal'];
  open(envelope: unknown): Promise<Uint8Array | undefined>;
}
export interface RosterPeerLinkPorts {
  readonly crypto: WebSecurityCryptoInput;
  hostId: string;
  roster(): RosterLinkSnapshot;
  now(): number;
  /** Use signEnvelope with this host's key. */
  sign(payload: RosterLinkProof): SignedRosterLinkProof | Promise<SignedRosterLinkProof>;
  /** Verify token issuer, audience, current membership and proof-bound caller host. */
  authorize(token: string, hostId: string, networkId: string): Promise<boolean>;
  /** Destination C3/C4 verification, including durable nonces. No session-peer shortcut. */
  verifyRequest(plaintext: Uint8Array, hostId: string): Promise<boolean>;
}
export interface RosterPeerLinks {
  connect(
    hostId: string,
    token: string,
    exchange: (proof: SignedRosterLinkProof, token: string) => Promise<SignedRosterLinkProof>,
  ): Promise<RosterPeerChannel>;
  accept(
    proof: SignedRosterLinkProof,
    token: string,
  ): Promise<{ proof: SignedRosterLinkProof; channel: RosterPeerChannel }>;
}

export const PO_ROSTER_PEER_SERVICE = 'po/roster-peer';
export const PO_ROSTER_PEER_CONTRACT: PoServiceContractTag<RosterPeerLinks, typeof PO_ROSTER_PEER_SERVICE, 'host'> =
  defineServiceContract<RosterPeerLinks>()(PO_ROSTER_PEER_SERVICE, {
    scope: 'host',
    description: 'Roster peer links: signed link proofs and channels between hosts on a shared roster.',
  });
