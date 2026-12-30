import { type TranscriptCapabilityPolicy, type ThreadViewOptions, useT } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ComponentType, useEffect, useSyncExternalStore } from 'react';

import { sessionStoreFor, streamedSessions } from '../../stores/sessionStore';
import { subscribeThread, threadStoreKey, unsubscribeThread } from '../../stores/threadStore';
import { ChildTranscriptBoundary } from './ChildTranscriptSurface';
import { Transcript, ReplyPortraitContext, type ReplyPortrait, type TranscriptTurnRenderProps } from './Timeline';

const THREAD_TEST_ID = 'thread-timeline';

function subscribeVisibility(notify: () => void) {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}

export interface ChildTranscriptPresentation {
  renderTurn?: ComponentType<TranscriptTurnRenderProps>;
  showThinking?: boolean;
  scrollerClassName?: string;
  replyPortrait?: ReplyPortrait;
  capabilities?: TranscriptCapabilityPolicy;
}
interface ThreadViewProps extends ChildTranscriptPresentation {
  sessionId: string;
  threadId: string;
  options?: ThreadViewOptions;
}

/**
 * A thread of the focused session, such as a subagent run's own journal, on
 * the same transcript as the session itself and followed only while shown.
 * The parent session id goes down with it so tool cards resolve renderers
 * while the host restricts their capabilities for inspection.
 *
 * `options` is how a caller that is not a whole tab asks for less: a grid card
 * shows the newest few entries at card scale.
 */
export function ThreadView(props: ThreadViewProps) {
  const visible = useSyncExternalStore(
    subscribeVisibility,
    () => !document.hidden,
    () => true,
  );
  return visible ? (
    <ChildTranscriptBoundary
      sessionId={props.sessionId}
      storeKey={threadStoreKey(props.sessionId, props.threadId)}
      source={{ kind: 'thread', threadId: props.threadId }}
      capabilities={props.capabilities}
    >
      <ReplyPortraitContext.Provider value={props.replyPortrait}>
        <VisibleThread {...props} />
      </ReplyPortraitContext.Provider>
    </ChildTranscriptBoundary>
  ) : null;
}

function VisibleThread({ sessionId, threadId, options, renderTurn, showThinking, scrollerClassName }: ThreadViewProps) {
  const t = useT();
  useEffect(() => {
    subscribeThread(sessionId, threadId, options?.limit);
    return () => unsubscribeThread(sessionId, threadId);
  }, [sessionId, threadId, options?.limit]);
  // The thread's fold is empty until its first transcript page is read, which is not an empty journal.
  const threadKey = threadStoreKey(sessionId, threadId);
  const loaded = useStore(streamedSessions, (state) => state.has(threadKey));

  return (
    <Transcript
      key={threadKey}
      store={sessionStoreFor(threadKey)}
      sessionId={sessionId}
      historyKey={threadKey}
      testId={THREAD_TEST_ID}
      limit={options?.limit}
      compact={options?.compact}
      renderTurn={renderTurn}
      showThinking={showThinking}
      scrollerClassName={scrollerClassName}
      childThread
      empty={
        !loaded ? (
          <LoadingState
            data-testid="thread-loading"
            label={t('webDashboard.session.loadingMessages', 'Loading messages')}
          />
        ) : (
          <EmptyState
            data-testid="thread-empty"
            title={t('webDashboard.session.noMessagesYetLower', 'no messages yet')}
            description={t(
              'webDashboard.session.threadEmptyDescription',
              "the agent's journal shows here as soon as it starts writing.",
            )}
          />
        )
      }
    />
  );
}
