import { isReadAuthorized, type ChildConversationSpec, type TranscriptCapabilityPolicy } from '@agimon-ai/po-core/web';
import { createContext, useContext, useMemo, useLayoutEffect, type ReactNode } from 'react';

import { restrictSlotPropsForChildTranscript } from '../../../core/restrictSlotProps';
import { accountStore } from '../../stores/accountStore';
import { resolveSessionLiveStatus, useSessionLiveStatus } from '../../stores/sessionLiveStatusStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { dropSessionStore, setSessionStreamed } from '../../stores/sessionStore';
import { dropThreads } from '../../stores/threadStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';

export interface ChildTranscriptSurface {
  surfaceId: string;
  ownerSessionId: string;
  storeKey: string;
  source: ChildConversationSpec['source'];
  capabilities: TranscriptCapabilityPolicy;
  onQuote?: (text: string) => void;
}
export const ChildTranscriptSurfaceContext = createContext<ChildTranscriptSurface | null>(null);
export function childTranscriptCapabilities(readable: boolean, guidance = false): TranscriptCapabilityPolicy {
  return {
    mode: guidance ? 'child-guidance' : 'child-inspect',
    toolInteraction: 'inspect',
    allowCopy: readable,
    allowQuote: readable && guidance,
    allowRewind: false,
    allowPluginMessageActions: false,
    allowLiveFeedbackBinding: false,
    allowSessionRecovery: false,
  };
}
// A nonfocused session fold can outlive its last view. Keep its authority until
// revocation, including while no panel is mounted. Thread folds have their own holds.
const childCaches = new Map<string, { sessionId: string; generation: string; thread: boolean }>();
function invalidateChildCaches() {
  for (const [key, cache] of childCaches) {
    const status = resolveSessionLiveStatus(cache.sessionId);
    if (status.authorization !== 'denied' && status.authGeneration === cache.generation) continue;
    childCaches.delete(key);
    if (cache.thread) dropThreads(cache.sessionId);
    dropSessionStore(key);
    setSessionStreamed(key, false);
  }
}
accountStore.subscribe(invalidateChildCaches);
sessionsStore.subscribe(invalidateChildCaches);
/** Standalone previews get the same inspection boundary as a full conversation. */
export function ChildTranscriptBoundary({
  sessionId,
  source,
  storeKey,
  children,
  capabilities,
}: {
  sessionId: string;
  source: ChildConversationSpec['source'];
  storeKey: string;
  children: ReactNode;
  capabilities?: TranscriptCapabilityPolicy;
}) {
  const parent = useContext(ChildTranscriptSurfaceContext);
  const status = useSessionLiveStatus(sessionId);
  useLayoutEffect(() => {
    if (!status || !isReadAuthorized(status)) return;
    childCaches.set(storeKey, { sessionId, generation: status.authGeneration, thread: source.kind === 'thread' });
  }, [storeKey, sessionId, status, source.kind]);
  if (!isReadAuthorized(status)) return null;
  if (parent?.storeKey === storeKey)
    return (
      <ChildTranscriptSurfaceContext.Provider key={status?.authGeneration} value={parent}>
        {children}
      </ChildTranscriptSurfaceContext.Provider>
    );
  const policy = childTranscriptCapabilities(true);
  if (capabilities?.allowCopy === false) policy.allowCopy = false;
  return (
    <ChildTranscriptSurfaceContext.Provider
      key={status?.authGeneration}
      value={{ surfaceId: storeKey, storeKey, ownerSessionId: sessionId, source, capabilities: policy }}
    >
      {children}
    </ChildTranscriptSurfaceContext.Provider>
  );
}
export function useTranscriptSlotProps(sessionId: string | null) {
  const host = usePluginSlotProps(sessionId);
  const surface = useContext(ChildTranscriptSurfaceContext);
  return useMemo(
    () =>
      surface && sessionId
        ? restrictSlotPropsForChildTranscript(host, { contentSessionId: sessionId, source: surface.source })
        : host,
    [surface, host, sessionId],
  );
}
