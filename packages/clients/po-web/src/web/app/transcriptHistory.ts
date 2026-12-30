import { BACKGROUND_CONTEXT, withCancel } from '@agimon-ai/po-contract/context';
import {
  whenTranscriptVisible,
  readDormantActivityRun,
  readDormantGroupedTranscriptPage,
  readDormantTranscriptItems,
  readDormantTranscriptPage,
} from '@agimon-ai/po-web-dashboard';
import { createPagedTranscript } from '@agimon-ai/po-web-dashboard';
import { recordBrowserPerformance } from '@agimon-ai/po-web-dashboard';

import type { TranscriptHandoff } from './protocolRuntime';

/** History belongs to the view, independently of any agent connection. */
export function attachTranscriptHistory(
  handoff: TranscriptHandoff,
  applyFrame: Parameters<typeof createPagedTranscript>[2],
  onToolFrame?: Parameters<typeof createPagedTranscript>[5],
): () => void {
  const { sessionId } = handoff;
  const lifetime = withCancel(BACKGROUND_CONTEXT);
  const reader: Parameters<typeof createPagedTranscript>[1] = {
    readTranscriptPage: (request, context) => readDormantTranscriptPage(sessionId, request, context.abortSignal),
    readGroupedTranscriptPage: (request, context) =>
      readDormantGroupedTranscriptPage(sessionId, request, context.abortSignal),
    readTranscriptItems: (request, context) => readDormantTranscriptItems(sessionId, request, context.abortSignal),
    readActivityRun: (request, context) => readDormantActivityRun(sessionId, request, context.abortSignal),
  };
  handoff.transcript?.attachReader(reader, { preserveDetached: true, context: lifetime.context });
  const transcript =
    handoff.transcript ??
    createPagedTranscript(sessionId, reader, applyFrame, lifetime.context, recordBrowserPerformance, onToolFrame);
  handoff.transcript = transcript;
  const cancelRead = whenTranscriptVisible(sessionId, () => transcript.initializeHistory());
  return () => {
    cancelRead();
    transcript.detachReader();
    lifetime.cancel(new Error('The saved history reader was replaced.'));
  };
}
