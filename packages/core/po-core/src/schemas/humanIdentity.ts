import { defineServiceContract } from './serverScope';

/** Host-verified caller, supplied out of band, never decoded from message arguments. */
export type HumanActor =
  | { readonly kind: 'host'; readonly person?: { readonly issuer: string; readonly subject: string } }
  | {
      readonly kind: 'member';
      readonly issuer: string;
      readonly subject: string;
      readonly org?: string;
      /** Host-attested membership generation. Absence cannot authorize incarnation-scoped operations. */
      readonly orgIncarnation?: number;
    };

/** Canonical recipient identifier for a verified human actor. Returns undefined when identity is absent. */
export function humanActorRecipientId(actor: HumanActor | undefined): string | undefined {
  if (!actor) return undefined;
  if (actor.kind === 'host') return 'host:owner';
  return `member:${actor.issuer}\0${actor.subject}`;
}

export interface HumanIdentity {
  readonly profileId: string;
  readonly name: string;
}

export type { HumanAuthor } from '@agimon-ai/po-agent/sessionFormat';

export interface PoHumanIdentityService {
  resolve(actor: HumanActor): Promise<HumanIdentity>;
}

export const PO_HUMAN_IDENTITY_SERVICE = 'po/human-identity';
export const PO_HUMAN_IDENTITY_CONTRACT = defineServiceContract<PoHumanIdentityService>()(PO_HUMAN_IDENTITY_SERVICE, {
  scope: 'host',
  description: 'Resolve a verified human caller to host-owned display identity at input admission.',
});
