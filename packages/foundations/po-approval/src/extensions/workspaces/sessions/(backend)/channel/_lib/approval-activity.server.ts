/**
 * This session's open approvals, for the Activity card. The list comes from the global queue and
 * carries the bounded description only, never a call's saved arguments.
 */
import { PO_APPROVAL_VOICE_EVENT } from '@agimon-ai/po-core/approval';
import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';

import { projectApprovalCard } from '../../../../../../services/approvalSession/projectCard';
import type { ApprovalSessionRoot } from '../../../../../../services/approvalSession/type';
import {
  approvalActivityChannelType,
  type ApprovalActivityPayload,
  type ApprovalCardWire,
} from '../../../../../../types/approvalActivity';

export function createApprovalActivityChannel(root: ApprovalSessionRoot): PoHubChannel {
  return {
    frameType: approvalActivityChannelType,
    perConnection: true,
    start(host) {
      const cards = new Map<string, readonly ApprovalCardWire[]>();
      const stops = new Map<string, () => void>();
      const refreshSeq = new Map<string, number>();
      const publishedSeq = new Map<string, number>();
      const needsPublish = new Set<string>();
      const failedRefresh = new Set<string>();
      let nextRefreshSeq = 0;
      const projectForConnection = (
        sessionId: string,
        rawCards: readonly ApprovalCardWire[],
        connection?: Parameters<ReturnType<PoHubChannel['start']>['payloadFor']>[1],
      ): ApprovalActivityPayload => {
        const isOwner = connection?.isHostOwner === true;
        const canInteract = !isOwner && connection?.canInteract?.(sessionId) === true;
        const approvals = rawCards.map((card) => projectApprovalCard(card, sessionId, isOwner, canInteract));
        // Tool approvals are app-only; never emit voiceCard while keeping pending approvals visible for the app.
        return { approvals };
      };
      const refresh = async (sessionId: string): Promise<void> => {
        const seq = (nextRefreshSeq += 1);
        refreshSeq.set(sessionId, seq);
        failedRefresh.delete(sessionId);
        const currentSession = root.current();
        if (currentSession === undefined) {
          // Unbound (restore, rebind, queue rebuild): keep the last bound list and publish nothing.
          // Rebinding fires onChanged and publishes the real list, including a genuine empty one.
          if (stops.has(sessionId) && refreshSeq.get(sessionId) === seq) publishedSeq.set(sessionId, seq);
          return;
        }
        let next: readonly ApprovalCardWire[];
        try {
          next = await currentSession.cards();
        } catch (error) {
          if (stops.has(sessionId) && refreshSeq.get(sessionId) === seq) failedRefresh.add(sessionId);
          throw error;
        }
        if (!stops.has(sessionId) || refreshSeq.get(sessionId) !== seq) return;
        publishedSeq.set(sessionId, seq);
        const changedCards = JSON.stringify(cards.get(sessionId)) !== JSON.stringify(next);
        const forcePublish = needsPublish.delete(sessionId);
        if (!changedCards && !forcePublish) return;
        cards.set(sessionId, next);
        host.publish(sessionId, projectForConnection(sessionId, next));
        if (!changedCards) return;
        // Read-only pending-approval notification for Voice surfaces; approval decisions remain app-only.
        const pending = next.filter((card) => card.state === 'pending');
        const single =
          pending.length === 1 &&
          pending[0]?.requirement === 'ask' &&
          pending[0]?.operation.kind !== 'escalation' &&
          pending[0]?.operation.kind !== 'review'
            ? pending[0]
            : undefined;
        const voicePayload =
          single === undefined
            ? null
            : (() => {
                const { state: _state, reason: _reason, ...voice } = single;
                return voice;
              })();
        host.directEvents.publish(PO_APPROVAL_VOICE_EVENT, sessionId, voicePayload);
      };
      const report = (sessionId: string) => (error: unknown) =>
        host.onNotice(
          `approval activity for ${sessionId} failed (${error instanceof Error ? error.message : String(error)})`,
        );
      return {
        payloadFor(scope, connection) {
          const seq = refreshSeq.get(scope.sessionId);
          if (seq !== undefined && publishedSeq.get(scope.sessionId) !== seq) {
            if (stops.has(scope.sessionId)) {
              needsPublish.add(scope.sessionId);
              if (failedRefresh.delete(scope.sessionId)) {
                void refresh(scope.sessionId).catch(report(scope.sessionId));
              }
            }
            return undefined;
          }
          const approvals = cards.get(scope.sessionId);
          return approvals === undefined ? undefined : projectForConnection(scope.sessionId, approvals, connection);
        },
        sessionAdded(scope) {
          if (stops.has(scope.sessionId)) return;
          const trigger = () => {
            void refresh(scope.sessionId).catch(report(scope.sessionId));
          };
          const unsubscribe = root.onChanged ? root.onChanged(trigger) : root.current()?.onChanged(trigger);
          stops.set(scope.sessionId, () => unsubscribe?.());
          trigger();
        },
        sessionRemoved(sessionId) {
          stops.get(sessionId)?.();
          stops.delete(sessionId);
          refreshSeq.delete(sessionId);
          publishedSeq.delete(sessionId);
          needsPublish.delete(sessionId);
          failedRefresh.delete(sessionId);
          cards.delete(sessionId);
        },
        close() {
          for (const stop of stops.values()) stop();
          stops.clear();
          refreshSeq.clear();
          publishedSeq.clear();
          needsPublish.clear();
          failedRefresh.clear();
          cards.clear();
        },
      };
    },
  };
}
