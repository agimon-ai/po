import type { WebTemplateRailSession } from '@agimon-ai/po-core/web';

/** A question, a pending approval, or background work blocks on the person. */
const needsYou = (session: WebTemplateRailSession): boolean => session.awaitingInput || (session.waitingCount ?? 0) > 0;

/**
 * The Sessions view, as Advanced draws it: what waits on the person, then the rest, each newest change first; no time sorts last.
 * Items are top-level sessions; `workNeedsYou` says whether one of a session's workflows or sub sessions waits,
 * which moves the session into "Needs you".
 */
export function sessionTimeline<T extends { session: WebTemplateRailSession }>(
  items: readonly T[],
  workNeedsYou: (sessionId: string) => boolean = () => false,
) {
  const sorted = [...items].sort((a, b) => (b.session.lastActivityAt ?? 0) - (a.session.lastActivityAt ?? 0));
  const waiting = ({ session }: T): boolean => needsYou(session) || workNeedsYou(session.id);
  return [
    { key: 'needs', title: 'Needs you', data: sorted.filter(waiting) },
    { key: 'recent', title: 'Recent', data: sorted.filter((item) => !waiting(item)) },
  ].filter((section) => section.data.length > 0);
}
