import { poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { voice } from '../../../../../../generated/client';
import { useHandoffState } from './voiceHandoff';
import { warnVoiceFrontend } from './voiceLogger';
import { voiceDeviceSelection, voiceMediaBrowserState, voiceOwnershipFrame } from './voiceMediaWakeStore';

export function useVoiceHandoff(sessionId: string | null, enabled = true) {
  const frame = useStore(voiceOwnershipFrame.store);
  const browser = useStore(voiceMediaBrowserState.store);
  const connected = enabled && browser?.sessionId === null && browser.realtime?.connection === 'connected';
  const [live, setLive] = useState<string>();
  useEffect(() => {
    if (!connected) return;
    let current = true;
    void voice.host
      .liveStatus()
      .then((result) => {
        if (current)
          setLive(
            result.ok && result.data.state === 'active' && result.data.media?.client
              ? (result.data.activeSessionId ?? undefined)
              : undefined,
          );
      })
      .catch((error: unknown) => {
        if (current) {
          // Clear the live ownership hint when status cannot be read so handoff falls back to the latest frame.
          setLive(undefined);
          warnVoiceFrontend(
            'Voice live handoff status check failed:',
            error instanceof Error ? error.name : typeof error,
          );
        }
      });
    return () => {
      current = false;
    };
  }, [connected, sessionId, frame?.transfer?.terminalOutcome]);
  const parsed = enabled ? poClientMetadataFrom({ header: clientMetadata() }) : undefined;
  const localDeviceId = parsed?.status === 'ok' ? parsed.metadata.deviceId : undefined;
  const localDeviceLabel = parsed?.status === 'ok' ? parsed.metadata.deviceName : undefined;
  return useHandoffState(
    voice,
    sessionId,
    enabled ? frame : undefined,
    voiceDeviceSelection,
    localDeviceId,
    localDeviceLabel,
    connected ? live : undefined,
  );
}
