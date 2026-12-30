import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

/** Keep the owner subscription separate from the step's transcript and dynamic channel. */
export function useStepTarget(
  { sessionId, retargetTransientTab, setTransientTabSession, holdSessionChannels, surfaceVisible }: WebPluginSlotProps,
  tabId: string,
  session: string | undefined,
  channel: { channel: string; parse: (value: unknown) => unknown; apply: (id: string, value: unknown) => void },
) {
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (retargetTransientTab)
      retargetTransientTab(tabId, {
        targetSessionId: session ?? null,
        retainComposer: false,
        presentation: session ? 'childConversation' : null,
      });
    else setTransientTabSession?.(tabId, session, false);
  }, [tabId, session, retargetTransientTab, setTransientTabSession]);
  useEffect(() => {
    if (!sessionId || !session || !revision || surfaceVisible === false) return;
    return holdSessionChannels?.(sessionId, (frame) => {
      if (frame.type !== channel.channel) return;
      const value = channel.parse(frame.payload);
      if (value) channel.apply(sessionId, value);
    });
  }, [revision, session, sessionId, channel, holdSessionChannels, surfaceVisible]);
  return () => refresh((n) => n + 1);
}
