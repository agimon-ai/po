import { liveDesktopConsent } from '@agimon-ai/po-core/native';
import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useCallback, useRef, useEffect, useSyncExternalStore } from 'react';
import { ScrollView, AppState, AccessibilityInfo, useWindowDimensions } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ApprovalCardWire } from '../../../../../../types/approvalActivity';
import { approvalVoiceHintSlot } from '../../../../../../types/voiceHint';
import { ApprovalActivitySection } from '../../_components/ApprovalActivitySection.native';
import type { ApprovalHandoff } from '../../_components/ApprovalActivitySection.types';
import { ApprovalAttentionRow } from '../../_components/ApprovalAttentionRow.native';
import { ApprovalEvidenceModal } from '../../_components/ApprovalEvidenceModal.native';
import { ApprovalReportSheet } from '../../_components/ApprovalReportSheet.native';
import { PinnedEvidencePreview } from '../../_components/PinnedEvidencePreview.native';
import { applyAnswers } from '../../_lib/approvalActivityModel';
import {
  answerApproval,
  approvalPresentationFor,
  refreshApprovals,
  useApprovalActivity,
  useApprovalSnapshotError,
  useHomeApprovalStatus,
} from '../../_lib/approvalActivityStore.native';
import { approvalIdentity } from '../../_lib/approvalPresentation';

const NO_SOURCES = (): (() => void) => () => undefined;

/** This session's own requests only; a gone session's cards are dismissed from Home. */
export function ApprovalAttentionFill(props: WebPluginSlotProps) {
  const t = useT();
  const activity = useApprovalActivity(props.sessionId);
  if (!props.openDockFace) return <ApprovalActivityFill {...props} transient />;
  const waiting = applyAnswers(activity.approvals, activity.answers).filter(
    (card) => card.state === 'pending' && card.canDecide !== false && !card.sessionGone,
  );
  if (!waiting.length) return null;
  const title =
    waiting.length === 1
      ? waiting[0]!.title
      : t('approval.ui.needDecision', '{count} need a decision', { count: waiting.length });
  return <ApprovalAttentionRow title={title} onPress={() => props.openDockFace?.('activity')} />;
}

export function ApprovalActivityFill(
  props: WebPluginSlotProps & { transient?: boolean; /** Shows only this request. */ only?: ApprovalCardWire },
) {
  const t = useT();
  const { sessionId, slotData } = props;
  const activity = useApprovalActivity(sessionId);
  const { offline } = useHomeApprovalStatus();
  const snapshotError = useApprovalSnapshotError(sessionId);
  const presentation = sessionId ? approvalPresentationFor(sessionId) : undefined;
  const read = presentation?.getSnapshot ?? zero;
  useSyncExternalStore(presentation?.subscribe ?? NO_SOURCES, read, read);
  const transient = props.transient === true;
  // A share of the screen, so the transcript stays visible on every phone size.
  const { height } = useWindowDimensions();
  const prompt = sessionId && transient ? presentation?.prompt(sessionId) : undefined;
  const key = prompt ? approvalIdentity(prompt) : undefined;
  const { pause, events } = useAttentionEvents(presentation, sessionId, key, offline);
  if (transient && !prompt) return null;
  const handoff: ApprovalHandoff | undefined =
    sessionId && presentation
      ? {
          transient,
          pause,
          busy: (card) => presentation.busy(sessionId, card),
          transfer: (card) => (transient ? presentation.later(sessionId, card) : presentation.review(sessionId, card)),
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
      {...(sessionId === null
        ? {}
        : {
            renderEvidence: ({ card, path, onClose }) => (
              <ApprovalEvidenceModal
                sessionId={sessionId}
                card={card}
                startPath={path ?? ''}
                onClose={onClose}
                {...(props.renderFilePreview ? { renderFilePreview: props.renderFilePreview } : {})}
              />
            ),
            renderReport: ({ card, onClose }) => (
              <ApprovalReportSheet
                sessionId={sessionId}
                card={card}
                onClose={onClose}
                {...(props.renderFilePreview ? { renderFilePreview: props.renderFilePreview } : {})}
              />
            ),
          })}
      approvals={prompt ? [prompt] : props.only ? [props.only] : cards}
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
    <ScrollView nestedScrollEnabled style={[styles.prompt, { maxHeight: height * 0.4 }]} {...events}>
      {section}
    </ScrollView>
  ) : (
    section
  );
}
const styles = StyleSheet.create({ prompt: { flexShrink: 1 } });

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
  const pause: Mount['pause'] = useCallback((reason, active) => owner.current?.pause(reason, active), []);
  useEffect(() => {
    if (!store || !sessionId || !key) return;
    const mount = store.mount(sessionId);
    owner.current = mount;
    const background = (state: string) => mount.pause('background', state !== 'active');
    background(AppState.currentState ?? 'inactive');
    const screenReader = (active: boolean) => mount.pause('accessibility', active);
    void AccessibilityInfo.isScreenReaderEnabled().then(screenReader);
    const stops = [
      AppState.addEventListener('change', background),
      AppState.addEventListener('blur', () => mount.pause('unfocused', true)),
      AppState.addEventListener('focus', () => mount.pause('unfocused', false)),
      AccessibilityInfo.addEventListener('screenReaderChanged', screenReader),
    ];
    return () => {
      for (const stop of stops) stop.remove();
      mount.unmount();
      owner.current = undefined;
    };
  }, [store, sessionId, key]);
  useEffect(() => pause('offline', offline), [pause, offline, key, store, sessionId]);
  return {
    pause,
    events: {
      onTouchStart: () => pause('touch', true),
      onTouchEnd: () => pause('touch', false),
      onTouchCancel: () => pause('touch', false),
      onScrollBeginDrag: () => pause('scroll', true),
      onScrollEndDrag: () => pause('scroll', false),
      onMomentumScrollBegin: () => pause('scroll', true),
      onMomentumScrollEnd: () => pause('scroll', false),
    },
  };
}
