import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { runFeedback } from '../../../../../services/feedbackSession';
import { feedbackActivityChannelType, type FeedbackActivityPayload } from '../../../../../types/feedbackActivity';
import sessionRoot from '../root.server';

export default defineChannel(
  Effect.gen(function* () {
    const root = yield* sessionRoot.tag;
    const invocation = yield* PoInvocation;
    return {
      frameType: feedbackActivityChannelType,
      perConnection: true,
      start(host) {
        const payloads = new Map<string, FeedbackActivityPayload>();
        const stops = new Map<string, () => void>();
        const refresh = async (sessionId: string) => {
          const stop = stops.get(sessionId);
          const session = root.current();
          if (!stop || !session) return;
          const cards = await runFeedback(invocation, undefined, () => session.cards());
          if (stops.get(sessionId) !== stop || root.current() !== session) return;
          payloads.set(sessionId, { cards });
          // Broadcast only an invalidation. The hub projects cards separately for each subscriber.
          host.publish(sessionId, { cards: [] });
        };
        const report = (error: unknown) => host.onNotice(`Feedback activity: ${String(error)}`);
        return {
          payloadFor: (scope, connection) => {
            const payload = payloads.get(scope.sessionId);
            if (!payload) return undefined;
            const actor = connection?.humanActor;
            if (
              !connection?.connectionId ||
              (root.voiceActive() &&
                connection.interactiveChannel !== 'phone' &&
                connection.interactiveChannel !== 'web') ||
              !actor ||
              (actor.kind === 'member' &&
                (!actor.issuer ||
                  !actor.subject ||
                  !Number.isSafeInteger(actor.orgIncarnation) ||
                  (actor.orgIncarnation ?? 0) < 1)) ||
              connection.canInteract?.(scope.sessionId) !== true
            )
              return { cards: [] };
            // A cached card can pass its deadline before the expiry change refreshes it; never resend one.
            return { cards: payload.cards.filter((card) => card.expiresAt > Date.now()) };
          },
          sessionAdded(scope) {
            const session = root.current();
            if (!session || stops.has(scope.sessionId)) return;
            stops.set(
              scope.sessionId,
              session.onChanged(() => {
                void refresh(scope.sessionId).catch(report);
              }),
            );
            void refresh(scope.sessionId).catch(report);
          },
          sessionRemoved(sessionId) {
            stops.get(sessionId)?.();
            stops.delete(sessionId);
            payloads.delete(sessionId);
          },
          close() {
            for (const stop of stops.values()) stop();
            stops.clear();
            payloads.clear();
          },
        };
      },
    } satisfies PoHubChannel;
  }),
);
