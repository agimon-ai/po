import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { voice } from '../../../../../../../generated/client';
import { finishLiveStart, takeLiveStart } from '../../_lib/liveStart';
import { useVoiceHandoff } from '../../_lib/useVoiceHandoff';
import { warnVoiceFrontend } from '../../_lib/voiceLogger';
import {
  activeVoiceSession,
  replySession,
  voiceLiveCaption,
  voiceLiveStart,
  voiceMediaBrowserState,
  voiceMediaPageRuntime,
  voiceRealtimeBrowserControls,
  voiceSwitchPending,
} from '../../_lib/voiceMediaWakeStore';
import { chooseVoiceMicrophone } from '../../_lib/voiceMicrophoneStore';
import { useVoiceReceipt } from '../../_lib/voiceReceipt';
import { deriveLiveVoicePresentation, voiceActivityView } from '../_lib/voiceActivityView';
import { FastComputerUse } from './FastComputerUse';
import { OutbackVoiceControls, VoiceConfirmation, voiceSessionConnected } from './OutbackVoiceControls';
import {
  VoiceActivityCard,
  VoicePreflight,
  type VoiceActivityCardProps,
  type VoiceCardActions,
  type VoiceCardState,
  type VoiceMode,
} from './VoiceActivityCard';

type SessionAction = 'activate' | 'deactivate' | 'switch' | 'mute' | 'unmute' | 'interrupt';

/**
 * The Voice group's container: picks what the card shows and runs its actions.
 * Session status supplies the media capabilities; Live sign-in is checked only
 * when the person picks it. Presentation stories use the card directly.
 */
export function OutbackVoice(props: WebPluginSlotProps) {
  if (!props.sessionId || !props.registeredModes?.includes('voice-auto')) return null;
  return <VoiceActivitySection key={props.sessionId} {...props} outback />;
}

export function VoiceActivitySection(props: WebPluginSlotProps & { outback?: boolean }) {
  const { sessionId, statuses, openSettings, registeredModes } = props;
  const t = useT();
  const view = voiceActivityView(statuses['po-voice'], t);
  const browserState = useStore(voiceMediaBrowserState.store);
  const liveCaptionState = useStore(voiceLiveCaption.store);
  const realtimeControls = useStore(voiceRealtimeBrowserControls.store);
  const playing = useStore(replySession.store, (id) => id === sessionId);
  const [choice, setChoice] = useState<VoiceMode>();
  const dailySession = useStore(activeVoiceSession.store);
  const switchPending = useStore(voiceSwitchPending.store);
  const connectedSession = voiceSessionConnected(props) ? sessionId : null;
  const handoff = useVoiceHandoff(sessionId, connectedSession !== null);
  const pendingRef = useRef(false);
  const unknownCount = useRef(0);
  const [preflight, setPreflight] = useState<{
    kind: 'checking' | 'signed-in' | 'signed-out' | 'unknown' | 'failed';
    unknownCount: number;
  }>();
  const liveStatus = preflight?.kind;
  const [liveAttempt, setLiveAttempt] = useState<{
    start: () => Promise<void>;
    initial: boolean;
  }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInHint, setSignInHint] = useState(false);
  const [liveCapability, setLiveCapability] = useState<{
    sessionId: string;
    realtime: boolean;
  }>();
  const registered = registeredModes?.includes('voice-auto') === true;
  useEffect(() => {
    if (sessionId === null || !registered) return;
    let disposed = false;
    void voice
      .session(sessionId)
      .status()
      .then((result) => {
        if (!disposed && result.ok)
          setLiveCapability({
            sessionId,
            realtime: result.data.media.realtime,
          });
      })
      .catch((error: unknown) => {
        warnVoiceFrontend('Voice capability read failed:', error instanceof Error ? error.name : typeof error);
        // A failed capability read offers Daily Work only, never an unverified Live action.
        if (!disposed) setLiveCapability({ sessionId, realtime: false });
      });
    return () => {
      disposed = true;
    };
  }, [registered, sessionId]);
  const canUseLive =
    sessionId === null ||
    (liveCapability?.sessionId === sessionId
      ? liveCapability.realtime
      : browserState?.realtime !== undefined ||
        view.mode === 'live' ||
        (switchPending?.sessionId === sessionId && switchPending?.mode === 'live'));

  const sessionRealtime =
    sessionId !== null && browserState?.sessionId === sessionId ? browserState.realtime : undefined;
  const globalRealtime = browserState?.sessionId === null ? browserState.realtime : undefined;
  const realtime = sessionRealtime ?? globalRealtime;
  const realtimeOpen = realtime !== undefined && realtime.connection !== 'closed';
  const controls =
    realtimeControls?.sessionId === null || realtimeControls?.sessionId === sessionId ? realtimeControls : undefined;
  const routeOwnerSessionId = handoff.sourceSessionId ?? (view.mode === 'live' ? sessionId : null);
  const livePresentation = deriveLiveVoicePresentation({
    viewedSessionId: sessionId,
    routeOwnerSessionId,
    routeReportsLive: view.mode === 'live',
    browserState,
    transferring: handoff.transfer?.terminalOutcome === null,
    captionState: liveCaptionState,
  });

  // The call can connect before this session's status says so. Ask the host whose call it is.
  const unclaimed = sessionId !== null && view.mode !== 'live' && globalRealtime?.connection === 'connected';
  const [liveHere, setLiveHere] = useState(false);
  useEffect(() => {
    if (!unclaimed) return;
    let disposed = false;
    void voice.host
      .liveStatus()
      .then((result) => {
        if (!disposed && result.ok) setLiveHere(result.data.activeSessionId === sessionId);
      })
      .catch((error: unknown) => {
        warnVoiceFrontend('Voice live owner check failed:', error instanceof Error ? error.name : typeof error);
      });
    return () => {
      disposed = true;
      setLiveHere(false);
    };
  }, [unclaimed, sessionId]);
  const ownCall = liveHere && (handoff.sourceSessionId ?? sessionId) === sessionId;

  const state = ((): VoiceCardState => {
    if (sessionId !== null && switchPending?.sessionId === sessionId)
      return { kind: 'switching', mode: switchPending.mode };
    if (
      sessionId !== null &&
      browserState?.sessionId === sessionId &&
      browserState.phase === 'conflict' &&
      view.mode !== 'off'
    )
      return { kind: 'conflict' };
    if (view.mode === 'auto') return { kind: 'daily', view, signInHint };
    if (livePresentation.media === 'failed' && view.mode !== 'manual')
      return {
        kind: 'live-failed',
        error: t('voice.ui.theLiveProviderDidNotAnswer', 'the live provider did not answer.'),
      };
    // Global Live belongs to the host. Only the session it is bound to publishes `voice live:`; every
    // other session offers to move it without claiming ownership or leaking captions.
    if (
      sessionId !== null &&
      view.mode !== 'live' &&
      sessionRealtime === undefined &&
      !ownCall &&
      (livePresentation.ownership === 'other-session' || globalRealtime?.connection === 'connected')
    )
      return { kind: 'live-elsewhere' };
    if (view.mode === 'live' || realtimeOpen)
      return {
        kind: 'live',
        // Missing realtime state maps to connecting, never connected/talking.
        realtime: realtime ?? {
          connection: 'connecting',
          listening: false,
          speaking: false,
          muted: false,
        },
        interrupted: browserState?.realtimeOutputInterrupted === true,
      };
    if (dailySession !== null && dailySession !== sessionId && view.mode === 'off') return { kind: 'daily-elsewhere' };
    if (view.mode === 'manual') return { kind: 'manual', view };
    return { kind: 'idle', view };
  })();

  const [choiceSession, setChoiceSession] = useState(sessionId);
  if (choiceSession !== sessionId || (choice && state.kind !== 'idle')) {
    setChoiceSession(sessionId);
    setChoice(undefined);
  }
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (error) {
      warnVoiceFrontend('Voice control request failed:', error instanceof Error ? error.name : typeof error);
      // Report the failure on the card without exposing provider details.
      setError(t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.'));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };
  const checkLive = async (allowUnknown = false) => {
    setPreflight({ kind: 'checking', unknownCount: unknownCount.current });
    try {
      const status = await voice.host.liveStatus();
      const data = status.ok ? status.data : undefined;
      const state =
        !data || typeof data !== 'object' || Array.isArray(data)
          ? 'failed'
          : data.signedIn === true
            ? 'signed-in'
            : data.signedIn === false
              ? 'signed-out'
              : 'unknown';
      const optedIn = allowUnknown && unknownCount.current >= 2;
      unknownCount.current = state === 'unknown' ? unknownCount.current + 1 : 0;
      setPreflight({ kind: state, unknownCount: unknownCount.current });
      setSignInHint(state === 'signed-out');
      return {
        allowed: state === 'signed-in' || (state === 'unknown' && optedIn),
        state: data?.state,
      };
    } catch (error) {
      warnVoiceFrontend('Voice live status check failed:', error instanceof Error ? error.name : typeof error);
      // Show the retry state and deny Live. A failed check is not an unknown sign-in.
      unknownCount.current = 0;
      setPreflight({ kind: 'failed', unknownCount: 0 });
      setSignInHint(false);
      return { allowed: false };
    }
  };
  const control = async (
    action: SessionAction,
    mode?: VoiceMode,
    browser?: { clientId: string; connectionId: string },
    takeoverGeneration?: number,
    allowUnknown = false,
    initial = false,
  ): Promise<void> => {
    if (sessionId === null) throw new Error(t('voice.ui.voiceControlsNeedASession', 'Voice controls need a session.'));
    if ((action === 'activate' || action === 'switch') && mode !== 'live') {
      const runtime = voiceMediaPageRuntime.store.state as
        | {
            prepareSessionActivation(
              sessionId: string,
              takeoverGeneration?: number,
            ): Promise<{ clientId: string; connectionId: string }>;
          }
        | undefined;
      if (!runtime)
        throw new Error(t('voice.ui.voiceMediaIsNotReadyInThisBrowser', 'Voice media is not ready in this browser.'));
      try {
        browser = await runtime.prepareSessionActivation(sessionId, takeoverGeneration);
      } catch (failure) {
        voiceMediaBrowserState.update((current) => {
          if (current?.sessionId !== sessionId || !current.ownershipConflict) return current;
          const generation = current.ownershipConflict.owner.generation;
          return {
            ...current,
            actions: {
              takeOver: () => {
                void run(() => control(action, mode, undefined, generation));
              },
              retry: () => {
                void run(() => control(action, mode));
              },
            },
          };
        });
        throw failure instanceof Error ? failure : new Error('Voice activation failed.', { cause: failure });
      }
    }
    // Retry and Take over after a Live conflict carry no lease, so they claim one like the first pick did.
    if ((action === 'switch' || action === 'activate') && mode === 'live' && !browser) {
      setLiveAttempt({
        start: () => control(action, mode, undefined, takeoverGeneration, true, initial),
        initial,
      });
      const status = await checkLive(allowUnknown);
      if (!status.allowed) return;
      if (initial && status.state !== undefined && status.state !== 'disabled') {
        setError(t('voice.ui.liveBusy', 'Live is already in use.'));
        return;
      }
      const runtime = voiceMediaPageRuntime.store.state as
        | {
            prepareLiveActivation(takeoverGeneration?: number): Promise<{ clientId: string; connectionId: string }>;
          }
        | undefined;
      if (!runtime)
        throw new Error(t('voice.ui.voiceMediaIsNotReadyInThisBrowser', 'Voice media is not ready in this browser.'));
      await chooseVoiceMicrophone();
      browser = await runtime.prepareLiveActivation(takeoverGeneration);
    }
    const result = await voice.session(sessionId).control({
      body: {
        action,
        ...(mode ? { mode } : {}),
        ...(browser ? { browser } : {}),
        ...(takeoverGeneration === undefined ? {} : { takeoverGeneration }),
      },
    });
    if (result.ok && result.data.ownershipConflict) {
      const conflict = result.data.ownershipConflict;
      const stale = takeoverGeneration !== undefined;
      voiceMediaBrowserState.update(() => ({
        sessionId,
        phase: 'conflict',
        ownershipConflict: conflict,
        ownership: {
          kind: stale ? 'stale' : 'conflict',
          ownerName: conflict.owner.deviceName,
        },
        actions: {
          takeOver: () => {
            void run(() => control(action, mode, undefined, conflict.owner.generation));
          },
          retry: () => {
            void run(() => control(action, mode));
          },
        },
      }));
      return;
    }
    if (!result.ok)
      throw new Error(result.error || t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.'));
  };
  /** Holds the group open while voice is briefly off between modes. */
  const switching = async (mode: VoiceMode, work: () => Promise<void>): Promise<void> => {
    if (sessionId === null) return;
    setSignInHint(false);
    const marker = { sessionId, mode };
    voiceSwitchPending.update(() => marker);
    try {
      await work();
    } finally {
      voiceSwitchPending.update((current) => (current === marker ? undefined : current));
    }
  };
  const withSwitch = (mode: VoiceMode, work: () => Promise<void>) => run(() => switching(mode, work));
  const liveStart = useStore(voiceLiveStart.store);
  const canStartLive = connectedSession !== null && state.kind === 'idle' && canUseLive && !playing;
  const startRequested = useEffectEvent(() => {
    if (sessionId === null || !takeLiveStart(sessionId)) return;
    setChoice('live');
    void run(() => control('activate', 'live', undefined, undefined, false, true));
  });
  useEffect(() => {
    if (!canStartLive || liveStart === undefined) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) startRequested();
    });
    return () => {
      cancelled = true;
    };
  }, [canStartLive, liveStart]);
  useEffect(() => {
    if (state.kind === 'live') finishLiveStart(sessionId);
  }, [state.kind, sessionId]);
  const pickLive = () => withSwitch('live', () => control('switch', 'live', undefined, undefined, false, true));
  const useDailyWork = () =>
    withSwitch('legacy', async () => {
      if (canUseLive) await liveControl('end');
      await control('activate', 'legacy');
    });
  const liveControl = async (action: 'end' | 'mute' | 'unmute' | 'interrupt'): Promise<void> => {
    const result = await voice.host.liveControl({ body: { action } });
    if (!result.ok)
      throw new Error(result.error || t('voice.ui.liveControlRequestFailed', 'Live control request failed.'));
  };
  const endLive = () =>
    void run(async () => {
      if (controls) controls.end();
      else await liveControl('end');
    });

  const actions: VoiceCardActions = {};
  let picker: VoiceActivityCardProps['picker'];
  switch (state.kind) {
    case 'switching':
      picker = { onPick: () => undefined, value: state.mode, disabled: true };
      break;
    case 'daily':
      if (sessionId === null) break;
      picker = {
        onPick: (mode) => {
          if (mode === 'live') void pickLive();
        },
        value: 'legacy',
        disabled: false,
      };
      if (view.phase !== 'starting' && view.phase !== 'draining')
        actions.mute = () => void run(() => control(view.microphoneMuted ? 'unmute' : 'mute'));
      actions.end = () => void run(() => control('deactivate'));
      if (openSettings) actions.signIn = () => openSettings('providers', { anchor: 'openai-codex' });
      break;
    case 'live': {
      const muted = state.realtime?.muted === true;
      picker = {
        onPick: (mode) => {
          if (mode === 'legacy') void useDailyWork();
        },
        value: 'live',
        disabled: false,
      };
      actions.mute = () =>
        void run(async () => {
          if (controls) controls.mute(!muted);
          else await liveControl(muted ? 'unmute' : 'mute');
        });
      actions.interrupt = () =>
        void run(async () => {
          if (controls) controls.interrupt();
          else await liveControl('interrupt');
        });
      actions.end = endLive;
      break;
    }
    case 'live-failed':
      picker = {
        onPick: (mode) => {
          if (mode === 'legacy') void useDailyWork();
        },
        value: 'live',
        disabled: false,
      };
      if (sessionId !== null) actions.useDailyWork = () => void useDailyWork();
      actions.end = endLive;
      break;
    case 'live-elsewhere':
      picker = { onPick: () => undefined, value: 'live', disabled: true };
      // Opening a session never moves Live; this explicit button does, keeping the call and microphone.
      if (connectedSession && handoff.mode === 'live' && handoff.move) actions.routeLiveHere = handoff.move;
      else if (sessionId !== null && connectedSession && !handoff.mode && !handoff.hasSelection)
        actions.routeLiveHere = () =>
          void run(async () => {
            const result = await voice.host.liveControl({
              body: { action: 'transfer', sessionId },
            });
            if (!result.ok)
              throw new Error(result.error || t('voice.ui.movingLiveHereFailed', 'Moving Live here failed.'));
          });
      break;
    case 'daily-elsewhere':
      picker = { onPick: () => undefined, value: 'legacy', disabled: true };
      if (connectedSession && handoff.mode === 'dailyWork') actions.moveDailyWorkHere = handoff.move;
      break;
    case 'conflict':
    case 'manual':
    case 'idle':
      break;
  }

  const ownershipState =
    browserState?.sessionId === sessionId || browserState?.sessionId === null ? browserState : undefined;
  const globalRetry = (action: () => void) =>
    run(async () => {
      const retry = async () => {
        if ((await checkLive(true)).allowed) action();
      };
      setLiveAttempt({ start: retry, initial: false });
      if ((await checkLive()).allowed) action();
    });
  const ownershipActions = ownershipState?.ownershipConflict ? ownershipState.actions : undefined;
  const preflightProps =
    liveStatus === 'checking' || liveStatus === 'failed' || liveStatus === 'unknown'
      ? {
          kind: liveStatus,
          unknownCount: preflight?.unknownCount,
          onRetry: () =>
            void run(async () => {
              await checkLive();
            }),
          onStartAnyway: liveAttempt
            ? () => void run(() => (liveAttempt.initial ? switching('live', liveAttempt.start) : liveAttempt.start()))
            : undefined,
        }
      : undefined;
  const receipt = useVoiceReceipt(connectedSession);
  const card: VoiceActivityCardProps = {
    receipt: state.kind === 'daily' || state.kind === 'live' ? receipt : undefined,
    state,
    caption: livePresentation.ownership === 'this-session' ? livePresentation.caption : undefined,
    picker: sessionId !== null && canUseLive ? picker : undefined,
    actions,
    handoff: connectedSession
      ? {
          ...handoff,
          sourceLabel:
            handoff.sourceLabel ??
            (handoff.sourceSessionId
              ? props.listSessions?.().find((session) => session.id === handoff.sourceSessionId)?.name
              : undefined),
          muted: globalRealtime?.muted ?? handoff.muted,
          pending: handoff.pending || (pending && !handoff.transfer),
        }
      : undefined,
    fastComputerUse:
      connectedSession && state.kind === 'live' && registeredModes?.includes('computer-use') ? (
        <FastComputerUse
          sessionId={connectedSession}
          status={statuses['po-fast-computer']}
          openSettings={openSettings ? (section) => openSettings(section) : undefined}
        />
      ) : undefined,
    pending: pending || handoff.pending,
    error,
    preflight: preflightProps,
    ownership: ownershipState?.ownership,
    ownershipActions:
      ownershipState?.sessionId === null && ownershipActions
        ? {
            retry: () => void globalRetry(ownershipActions.retry),
            takeOver: () => void globalRetry(ownershipActions.takeOver),
          }
        : ownershipActions,
  };
  if (props.outback)
    return (
      <OutbackVoiceControls
        slot={props}
        card={card}
        canUseLive={canUseLive}
        signInHint={signInHint}
        start={(mode) => void run(() => control('activate', mode, undefined, undefined, false, true))}
      />
    );
  if (sessionId && state.kind === 'idle' && !ownershipState?.ownership && !handoff.transfer) {
    const destination = props.listSessions?.().find((item) => item.id === sessionId)?.name ?? sessionId;
    return (
      <div data-voice-phase="idle" className="flex flex-col gap-2 px-1 text-sm text-po-text">
        {!connectedSession ? (
          <p>{t('voice.outback.offline', 'Connect to this conversation to start voice.')}</p>
        ) : playing ? (
          <p>{t('voice.outback.stopReplies', 'Mute spoken replies before starting voice.')}</p>
        ) : choice ? (
          <VoiceConfirmation
            mode={choice === 'live' ? 'live' : 'daily'}
            destination={destination}
            pending={pending}
            canStart={!pending && (choice === 'legacy' || canUseLive)}
            onCancel={() => {
              finishLiveStart(sessionId);
              setChoice(undefined);
              setError(null);
              setPreflight(undefined);
              setSignInHint(false);
            }}
            onStart={() => void run(() => control('activate', choice, undefined, undefined, false, true))}
          />
        ) : (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setChoice('legacy')}>
              {t('voice.outback.daily', 'Daily Work')}
            </Button>
            {canUseLive && (
              <Button variant="outline" onClick={() => setChoice('live')}>
                {t('voice.ui.live', 'Live')}
              </Button>
            )}
          </div>
        )}
        {choice === 'live' && connectedSession && !playing && (
          <>
            {signInHint && (
              <Button variant="outline" onClick={() => openSettings?.('providers', { anchor: 'openai-codex' })}>
                {t('voice.outback.signIn', 'Sign in to OpenAI Codex for Live')}
              </Button>
            )}
            <VoicePreflight pending={pending} preflight={preflightProps} />
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    );
  }
  return <VoiceActivityCard {...card} />;
}
