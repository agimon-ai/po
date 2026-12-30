import { type ThreadViewOptions, useT } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import { sessionsStore } from '../../stores/sessionsStore';
import { sessionStoreFor, streamedSessions } from '../../stores/sessionStore';
import { ChildTranscriptBoundary } from './ChildTranscriptSurface';
import type { ChildTranscriptPresentation } from './ThreadView';
import { Transcript, ReplyPortraitContext } from './Timeline';

const SESSION_TRANSCRIPT_TEST_ID = 'session-transcript';

/**
 * Another session's conversation, drawn inside a plugin panel of the focused one.
 *
 * It reads the same store the session's own tab reads. `watch` is what fills
 * that store while this is mounted without focusing the session; the app owns
 * it because only the app can open a protocol connection.
 */
interface SessionTranscriptProps extends ChildTranscriptPresentation {
  sessionId: string;
  options?: ThreadViewOptions;
  watch: (id: string) => () => void;
}
export function SessionTranscriptView(props: SessionTranscriptProps) {
  return (
    <ChildTranscriptBoundary
      sessionId={props.sessionId}
      source={{ kind: 'session', sessionId: props.sessionId }}
      storeKey={props.sessionId}
      capabilities={props.capabilities}
    >
      <ReplyPortraitContext.Provider value={props.replyPortrait}>
        <VisibleSession {...props} />
      </ReplyPortraitContext.Provider>
    </ChildTranscriptBoundary>
  );
}
function VisibleSession({
  sessionId,
  options,
  watch,
  renderTurn,
  showThinking,
  scrollerClassName,
}: SessionTranscriptProps) {
  const t = useT();
  const focusedId = useStore(sessionsStore, (state) => state.activeId);
  const dormant = useStore(sessionsStore, (state) => state.byId[sessionId]?.summary.dormant === true);
  useEffect(() => (focusedId !== sessionId ? watch(sessionId) : undefined), [sessionId, focusedId, dormant, watch]);
  // Until the first history page lands an empty store means not read yet, not an empty conversation.
  const loaded = useStore(streamedSessions, (state) => state.has(sessionId));

  return (
    <Transcript
      key={sessionId}
      store={sessionStoreFor(sessionId)}
      sessionId={sessionId}
      historyKey={sessionId}
      testId={SESSION_TRANSCRIPT_TEST_ID}
      limit={options?.limit}
      compact={options?.compact}
      scrollerClassName={scrollerClassName}
      renderTurn={renderTurn}
      showThinking={showThinking}
      empty={
        !loaded ? (
          <LoadingState
            data-testid="session-transcript-loading"
            label={t('webDashboard.session.loadingConversation', 'Loading conversation')}
          />
        ) : (
          <EmptyState
            data-testid="session-transcript-empty"
            title={t('webDashboard.session.noMessagesYetLower', 'no messages yet')}
            description={t(
              'webDashboard.session.transcriptEmptyDescription',
              "the session's conversation shows here as soon as its agent starts.",
            )}
          />
        )
      }
    />
  );
}
