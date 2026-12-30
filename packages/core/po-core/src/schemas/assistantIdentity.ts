import type { PoSessionIdentity } from './hubChannelPresence';
import { COORDINATOR_SESSION_PROVENANCE, type PoSessionAssistant } from './hubChannelSelection';

/** The facts every host view of a session already carries. */
export interface AssistantIdentityFacts {
  readonly name?: string;
  readonly profile?: { readonly name: string; readonly displayName?: string };
  readonly identity?: PoSessionIdentity;
  readonly bot?: PoSessionAssistant; // po-assistant-terminology: ignore - legacy wire field
  readonly sessionProvenance?: string;
}

/** An ordinary session keeps its own title, so it has no assistant name. */
export function isAssistantSession(facts: AssistantIdentityFacts): boolean {
  return (
    // po-assistant-terminology: ignore - legacy wire field
    facts.bot !== undefined ||
    facts.sessionProvenance === COORDINATOR_SESSION_PROVENANCE ||
    facts.identity?.position !== undefined
  );
}

/** Display name, then the coordinator's persona name, then the profile name, then the session title. */
export function assistantDisplayName(facts: AssistantIdentityFacts, displayName?: string): string | undefined {
  return [facts.profile?.displayName, displayName, facts.identity?.personaName, facts.profile?.name, facts.name]
    .find((candidate) => candidate !== undefined && candidate.trim() !== '')
    ?.trim();
}

/** Who is asking, on a card or a message: "Mira · Director of Sales", or undefined for an ordinary session. */
export function assistantCardLabel(facts: AssistantIdentityFacts): string | undefined {
  if (!isAssistantSession(facts)) return undefined;
  const name = assistantDisplayName(facts);
  const title = facts.identity?.position?.title;
  return name === undefined || title === undefined ? (name ?? title) : name + ' · ' + title;
}
