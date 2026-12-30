import { createApiClient, sessionApiAddress, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, OptionLabel, OptionRow, VolumeIcon } from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { warnVoiceFrontend } from '../../_lib/voiceLogger';
import {
  activeVoiceSession,
  replySession,
  voiceMediaBrowserState,
  voiceMediaPageRuntime,
} from '../../_lib/voiceMediaWakeStore';
import { modeRoutes } from '../_lib/modeRoutes';

const modes = createApiClient(modeRoutes, {
  scopes: ['session'] as const,
  basePath: 'modes',
  transport: (input, init) => browserTransport.fetch(input, init),
  sessionAddress: sessionApiAddress,
});

interface ReplyRuntime {
  prepareReplies(sessionId: string): Promise<void>;
  releaseReplies(sessionId: string): void;
}

/** Menu rows unmount on click. The page runtime owns playback until mute or a session change. */
export function SpokenRepliesMenuItem({
  sessionId,
  registeredModes,
  ownerLiveStatus,
  resolveSessionLiveStatus,
  outback,
}: WebPluginSlotProps & { outback?: boolean }) {
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const t = useT();
  const enabled = useStore(replySession.store, (id) => id === sessionId);
  const daily = useStore(activeVoiceSession.store);
  const media = useStore(voiceMediaBrowserState.store);
  const runtime = useStore(voiceMediaPageRuntime.store) as ReplyRuntime | undefined;
  const connected = () => {
    const status = sessionId && resolveSessionLiveStatus ? resolveSessionLiveStatus(sessionId) : ownerLiveStatus;
    return status?.connection === 'connected' && status.freshness === 'live' && status.authorization === 'interactive';
  };
  if (!sessionId || !registeredModes?.includes('voice-auto') || !runtime || !connected()) return null;
  const live = media?.realtime && media.realtime.connection !== 'closed';
  const toggle = async () => {
    if (!connected()) return;
    if (outback) {
      setFailed(false);
      setPending(true);
    }
    try {
      if (!enabled) await runtime.prepareReplies(sessionId);
      if (!connected()) {
        runtime.releaseReplies(sessionId);
        return;
      }
      const result = await modes.session(sessionId).action({
        body: { mode: 'voice-auto', action: enabled ? 'mute-replies' : 'speak-replies' },
      });
      if (!result.ok) throw new Error(result.error);
      if (enabled) runtime.releaseReplies(sessionId);
    } catch (error) {
      runtime.releaseReplies(sessionId);
      if (outback) setFailed(true);
      warnVoiceFrontend('Spoken replies unavailable:', error instanceof Error ? error.name : typeof error);
    } finally {
      if (outback) setPending(false);
    }
  };
  if (outback)
    return (
      <>
        <Button
          variant="ghost"
          disabled={pending || (!enabled && (!!daily || !!live))}
          aria-label={
            enabled
              ? t('voice.ui.muteReplies', 'Mute spoken replies')
              : t('voice.ui.speakReplies', 'Speak replies without microphone')
          }
          aria-pressed={enabled}
          onClick={() => void toggle()}
        >
          <VolumeIcon aria-hidden />
          {!enabled && t('voice.ui.speakReplies', 'Speak replies without microphone')}
        </Button>
        {failed && (
          <span role="alert" className="bg-po-panel p-2 text-sm text-po-yellow">
            {t('voice.outback.playbackFailed', 'Could not change playback. Try again.')}
          </span>
        )}
      </>
    );
  return (
    <OptionRow
      role="menuitemcheckbox"
      aria-checked={enabled}
      disabled={!enabled && (!!daily || !!live)}
      density="compact"
      data-testid="composer-menu-spoken-replies"
      className="w-full text-po-text hover:bg-po-tint-blue"
      onClick={() => void toggle()}
    >
      <VolumeIcon aria-hidden className="h-3 w-3 shrink-0" />
      <OptionLabel density="compact">
        {enabled
          ? t('voice.ui.muteReplies', 'Mute spoken replies')
          : t('voice.ui.speakReplies', 'Speak replies without microphone')}
      </OptionLabel>
    </OptionRow>
  );
}
