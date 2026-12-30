import { liveDesktopConsent } from '@agimon-ai/po-core/web';
import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ActivityPanelContext } from '@agimon-ai/po-web-components';
import { useCallback, useRef, useEffect, useContext, useSyncExternalStore } from 'react';

import { approvalVoiceHintSlot } from '../../../../../../types/voiceHint';
import { ApprovalActivitySection } from '../../_components/ApprovalActivitySection';
import type { ApprovalHandoff } from '../../_components/ApprovalActivitySection.types';
import { PinnedEvidencePreview } from '../../_components/PinnedEvidencePreview';
import { applyAnswers } from '../../_lib/approvalActivityModel';
import {
  answerApproval,
  approvalPresentationFor,
  refreshApprovals,
  useApprovalActivity,
  useApprovalSnapshotError,
  useHomeApprovalStatus,
} from '../../_lib/approvalActivityStore';
import { approvalIdentity, isComputerConsent } from '../../_lib/approvalPresentation';

const NO_SOURCES = (): (() => void) => () => undefined;

/** This session's own requests only; a gone session's cards are dismissed from Home. */
export function ApprovalAttentionFill(props: WebPluginSlotProps) {
  return <ApprovalActivityFill {...props} transient />;
}

export function ApprovalActivityFill(props: WebPluginSlotProps & { transient?: boolean }) {
  const t = useT();
  const { sessionId, slotData } = props;
  const activity = useApprovalActivity(sessionId);
  const { offline } = useHomeApprovalStatus();
  const snapshotError = useApprovalSnapshotError(sessionId);
  const presentation = sessionId ? approvalPresentationFor(sessionId) : undefined;
  const read = presentation?.getSnapshot ?? zero;
  useSyncExternalStore(presentation?.subscribe ?? NO_SOURCES, read, read);
  const transient = props.transient === true;
  const host = useContext(ActivityPanelContext);
  const panel = host?.sessionId === sessionId ? host : null;
  const activityOpen = panel?.open;
  const candidate = sessionId && transient ? presentation?.prompt(sessionId) : undefined;
  const prompt = candidate && (!activityOpen || isComputerConsent(candidate)) ? candidate : undefined;
  const key = prompt ? approvalIdentity(prompt) : undefined;
  const { pause, events } = useAttentionEvents(presentation, sessionId, key, offline);
  if (transient && !prompt) return null;
  const handoff: ApprovalHandoff | undefined =
    sessionId && presentation
      ? {
          transient,
          pause,
          busy: (card) => presentation.busy(sessionId, card),
          transfer: (card) => {
            if (transient) {
              if (panel) {
                if (isComputerConsent(card)) presentation.later(sessionId, card);
                panel.setOpen(true);
              } else {
                presentation.later(sessionId, card);
                props.openDockFace?.('activity');
              }
            } else {
              panel?.setOpen(false);
              presentation.review(sessionId, card);
            }
          },
          feedback: (card) => presentation.feedback(sessionId, card),
          setFeedback: (card, text) => presentation.setFeedback(sessionId, card, text),
        }
      : undefined;
  const cards = applyAnswers(activity.approvals, activity.answers);
  const section = (
    <ApprovalActivitySection
      liveSource={{ sessionId, send: props.sendSessionFrame, replies: liveDesktopConsent.privateReplies }}
      handoff={handoff}
      key={key ?? sessionId}
      compacting={props.compacting === true}
      renderArtifact={(_path, card, pinIndex = 0) =>
        sessionId === null || !card ? null : (
          <PinnedEvidencePreview sessionId={sessionId} card={card} pinIndex={pinIndex} />
        )
      }
      approvals={prompt ? [prompt] : (presentation?.railCards(sessionId, cards) ?? cards)}
      error={activity.error}
      {...(activity.cardErrors ? { cardErrors: activity.cardErrors } : {})}
      offline={offline}
      {...((activity.snapshotError ?? snapshotError) ? { snapshotError: activity.snapshotError ?? snapshotError } : {})}
      onRetry={() => void refreshApprovals()}
      {...(activity.voiceCard && sessionId && activity.approvals.filter((card) => card.state === 'pending').length === 1
        ? { voice: { card: activity.voiceCard, sources: slotData(approvalVoiceHintSlot).map((fill) => fill.data) } }
        : {})}
      onDecide={(card, decision, feedback, liveReviewId) => {
        if (!sessionId || !presentation || card.sessionGone === true)
          return Promise.resolve(t('approval.error.sessionUnavailable', 'Approvals are not kept in this session.'));
        return presentation.decide(sessionId, card, decision, offline, feedback ?? '', liveReviewId);
      }}
      onDismiss={(card) =>
        sessionId && void answerApproval(sessionId, card.id, 'dismiss', { id: card.id, revision: card.revision })
      }
    />
  );
  return transient ? (
    <div
      className="flex max-h-[40dvh] min-h-0 flex-col px-3 sm:px-5 in-data-[composer-inset=none]:px-0 sm:in-data-[composer-inset=none]:px-0"
      {...events}
    >
      {section}
    </div>
  ) : (
    section
  );
}

const zero = () => 0;
type Presentation = NonNullable<ReturnType<typeof approvalPresentationFor>>;
type Mount = ReturnType<Presentation['mount']>;
function useAttentionEvents(
  store: Presentation | undefined,
  sessionId: string | null,
  key: string | undefined,
  offline: boolean,
) {
  const owner = useRef<Mount | undefined>(undefined);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pause: Mount['pause'] = useCallback((reason, active) => owner.current?.pause(reason, active), []);
  useEffect(() => () => clearTimeout(scrollTimer.current), []);
  useEffect(() => {
    if (!store || !sessionId || !key) return;
    const mount = store.mount(sessionId);
    owner.current = mount;
    const visibility = () => mount.pause('hidden', document.hidden);
    const blur = () => mount.pause('unfocused', true);
    const focus = () => mount.pause('unfocused', false);
    const release = () => mount.pause('pointer', false);
    visibility();
    if (!document.hasFocus()) blur();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      mount.unmount();
      owner.current = undefined;
    };
  }, [store, sessionId, key]);
  useEffect(() => pause('offline', offline), [pause, offline, key, store, sessionId]);
  return {
    pause,
    events: {
      onPointerEnter: (event: { pointerType: string }) => {
        if (event.pointerType !== 'touch') pause('hover', true);
      },
      onPointerLeave: () => pause('hover', false),
      onFocus: () => pause('focus', true),
      onBlur: () => pause('focus', false),
      onPointerDown: () => pause('pointer', true),
      onScrollCapture: () => {
        pause('scroll', true);
        clearTimeout(scrollTimer.current);
        scrollTimer.current = setTimeout(() => {
          pause('scroll', false);
        }, 1500);
      },
    },
  };
}
