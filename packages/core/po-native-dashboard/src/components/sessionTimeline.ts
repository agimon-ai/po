// ponytail: copy of po-template-advanced's _lib/sessionTimeline.ts (its web rail keeps one); share through po-core if a third copy appears.
import { t, type WebTemplateRailSession } from '@agimon-ai/po-core/native';

/** A question, a pending approval, or background work blocks on the person. */
const needsYou = (session: WebTemplateRailSession): boolean => session.awaitingInput || (session.waitingCount ?? 0) > 0;

/** A session also needs the person when one of its workflows or sub sessions does, since they fold inside it. */
const itemNeedsYou = ({ session, workNeedsYou }: { session: WebTemplateRailSession; workNeedsYou?: boolean }) =>
  needsYou(session) || workNeedsYou === true;

/** The Sessions view: what waits on the person, then the rest, each newest change first; no time sorts last. */
export function sessionTimeline<T extends { session: WebTemplateRailSession; workNeedsYou?: boolean }>(
  items: readonly T[],
) {
  const sorted = [...items].sort((a, b) => (b.session.lastActivityAt ?? 0) - (a.session.lastActivityAt ?? 0));
  return [
    { key: 'needs', title: t('nativeDashboard.sessions.needsYou', 'Needs you'), data: sorted.filter(itemNeedsYou) },
    {
      key: 'recent',
      title: t('nativeDashboard.sessions.recent', 'Recent'),
      data: sorted.filter((item) => !itemNeedsYou(item)),
    },
  ].filter((section) => section.data.length > 0);
}
