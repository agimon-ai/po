/**
 * Reading the voice status line the session publishes.
 *
 * Voice reports itself through one footer status string, which is all a TUI
 * needs beside its spinner. A cockpit has room to say more, so the string is
 * parsed back into the state it describes: the phase, whether anything is
 * happening right now, and the elapsed time a recording carries.
 */

import type { LiveVoicePresentation, LiveVoiceState } from '../../../../../../types/realtime';

/** The braille spinner frames the manual indicator prefixes to its status. */
const SPINNER = /^[⠀-⣿]\s*/u;
const AUTO_PREFIX = 'voice auto:';
/** Published while this session holds the hub's Live conversation route. */
const LIVE_PREFIX = 'voice live:';
const MANUAL_PREFIX = 'voice:';
/** `recording 1:07` carries how long the microphone has been open. */
const ELAPSED = /\b(\d+:[0-5]\d)\b/u;

export type VoicePhase =
  | 'idle'
  | 'starting'
  | 'muted'
  | 'listening'
  | 'hearing'
  | 'processing'
  | 'composing'
  | 'sending'
  | 'narrating'
  | 'confirming'
  | 'waiting'
  | 'draining'
  | 'recording'
  | 'transcribing';

export type VoiceTone = 'idle' | 'live' | 'attention';

export interface VoiceActivityView {
  /**
   * 'auto' while daily work (autonomous capture) runs, 'live' while this session
   * holds the Live conversation, 'manual' for one-shot dictation, 'off' when nothing is.
   */
  mode: 'auto' | 'live' | 'manual' | 'off';
  phase: VoicePhase;
  /** The phase in words, for the panel's headline. */
  label: string;
  /** What the phase means, or the empty string when the label says it all. */
  detail: string;
  tone: VoiceTone;
  /** True while the microphone is open or work is in flight; the dot pulses on this. */
  active: boolean;
  /** True while autonomous voice remains enabled but microphone capture is paused. */
  microphoneMuted: boolean;
  /** `1:07` while a manual recording runs, empty otherwise. */
  elapsed: string;
}

const IDLE: VoiceActivityView = {
  mode: 'off',
  phase: 'idle',
  label: 'not listening',
  detail: 'start autonomous capture from the modes, or dictate one message with the voice tool.',
  tone: 'idle',
  active: false,
  microphoneMuted: false,
  elapsed: '',
};

const AUTO_PHASES: { match: string; phase: VoicePhase; label: string; detail: string; tone: VoiceTone }[] = [
  {
    match: 'sending composed prompt',
    phase: 'sending',
    label: 'sending draft',
    detail: 'handing the complete composed prompt to Pi.',
    tone: 'live',
  },
  {
    match: 'composing',
    phase: 'composing',
    label: 'composing prompt',
    detail: 'speech segments are buffered until you say Po send or Po cancel.',
    tone: 'attention',
  },
  {
    match: 'hearing speech',
    phase: 'hearing',
    label: 'hearing you',
    detail: 'speech detected; it will transcribe when you pause.',
    tone: 'live',
  },
  {
    match: 'processing while listening',
    phase: 'processing',
    label: 'transcribing',
    detail: 'still listening while it works out what you said.',
    tone: 'live',
  },
  {
    match: 'narrating',
    phase: 'narrating',
    label: 'narrating',
    detail: 'reading the reply aloud.',
    tone: 'live',
  },
  {
    match: 'microphone muted',
    phase: 'muted',
    label: 'microphone muted',
    detail: 'narration remains active; unmute to start a fresh capture.',
    tone: 'idle',
  },
  {
    match: 'confirmation needed',
    phase: 'confirming',
    label: 'needs confirmation',
    detail: 'it is waiting on an answer before it acts.',
    tone: 'attention',
  },
  {
    match: 'waiting for keyboard input',
    phase: 'waiting',
    label: 'waiting for the keyboard',
    detail: 'something asked for typed input, so capture is paused.',
    tone: 'attention',
  },
  {
    match: 'draining',
    phase: 'draining',
    label: 'stopping',
    detail: 'finishing what it already heard.',
    tone: 'attention',
  },
  {
    match: 'starting',
    phase: 'starting',
    label: 'starting',
    detail: 'preparing autonomous microphone capture.',
    tone: 'live',
  },
  { match: 'listening', phase: 'listening', label: 'listening', detail: '', tone: 'live' },
];
/** The voice panel's state, read from the raw `po-voice` status the session published. */
function parseVoiceActivityView(status: string | undefined): VoiceActivityView {
  const raw = (status ?? '').replace(SPINNER, '').trim();
  if (raw === '') return IDLE;

  if (raw.startsWith(AUTO_PREFIX)) {
    const rest = raw.slice(AUTO_PREFIX.length).trim();
    const microphoneMuted = rest.includes('microphone muted');
    const found = AUTO_PHASES.find((candidate) => rest.includes(candidate.match));
    if (!found)
      return {
        ...IDLE,
        mode: 'auto',
        label: rest || 'listening',
        detail: '',
        tone: 'live',
        active: true,
        microphoneMuted,
      };
    return {
      mode: 'auto',
      phase: found.phase,
      label: found.label,
      detail: found.detail,
      tone: found.tone,
      active: found.phase !== 'muted',
      microphoneMuted,
      elapsed: '',
    };
  }

  if (raw.startsWith(LIVE_PREFIX)) {
    return {
      mode: 'live',
      phase: 'listening',
      label: 'talking',
      detail: '',
      tone: 'live',
      active: true,
      microphoneMuted: false,
      elapsed: '',
    };
  }

  if (raw.startsWith(MANUAL_PREFIX)) {
    const rest = raw.slice(MANUAL_PREFIX.length).trim();
    const recording = rest.startsWith('recording');
    return {
      mode: 'manual',
      phase: recording ? 'recording' : 'transcribing',
      label: recording ? 'recording' : 'transcribing',
      detail: recording ? 'the microphone is open; it sends when you stop.' : 'turning what you said into text.',
      tone: recording ? 'attention' : 'live',
      active: true,
      microphoneMuted: false,
      elapsed: recording ? (ELAPSED.exec(rest)?.[1] ?? '') : '',
    };
  }

  // An unfamiliar line is still the session talking, so it is shown as it came.
  return {
    mode: 'auto',
    phase: 'listening',
    label: raw,
    detail: '',
    tone: 'live',
    active: true,
    microphoneMuted: false,
    elapsed: '',
  };
}

/** Localize presentation only, after reading the unchanged voice status protocol. */
export function voiceActivityView(
  status: string | undefined,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): VoiceActivityView {
  const view = parseVoiceActivityView(status);
  const messages: Record<string, () => string> = {
    'composing prompt': () => t('voice.ui.composingPrompt', 'composing prompt'),
    'finishing what it already heard.': () =>
      t('voice.ui.finishingWhatItAlreadyHeard', 'finishing what it already heard.'),
    'handing the complete composed prompt to Pi.': () =>
      t('voice.ui.handingTheCompleteComposedPromptToPi', 'handing the complete composed prompt to Pi.'),
    'hearing you': () => t('voice.ui.hearingYou', 'hearing you'),
    'it is waiting on an answer before it acts.': () =>
      t('voice.ui.itIsWaitingOnAnAnswerBeforeItActs', 'it is waiting on an answer before it acts.'),
    listening: () => t('voice.ui.listening', 'listening'),
    'microphone muted': () => t('voice.ui.microphoneMuted', 'microphone muted'),
    narrating: () => t('voice.ui.narrating', 'narrating'),
    'narration remains active; unmute to start a fresh capture.': () =>
      t(
        'voice.ui.narrationRemainsActiveUnmuteToStartAFreshCapture',
        'narration remains active; unmute to start a fresh capture.',
      ),
    'needs confirmation': () => t('voice.ui.needsConfirmation', 'needs confirmation'),
    'not listening': () => t('voice.ui.notListening', 'not listening'),
    'preparing autonomous microphone capture.': () =>
      t('voice.ui.preparingAutonomousMicrophoneCapture', 'preparing autonomous microphone capture.'),
    'reading the reply aloud.': () => t('voice.ui.readingTheReplyAloud', 'reading the reply aloud.'),
    recording: () => t('voice.ui.recording', 'recording'),
    'sending draft': () => t('voice.ui.sendingDraft', 'sending draft'),
    'something asked for typed input, so capture is paused.': () =>
      t(
        'voice.ui.somethingAskedForTypedInputSoCaptureIsPaused',
        'something asked for typed input, so capture is paused.',
      ),
    'speech detected; it will transcribe when you pause.': () =>
      t('voice.ui.speechDetectedItWillTranscribeWhenYouPause', 'speech detected; it will transcribe when you pause.'),
    'speech segments are buffered until you say Po send or Po cancel.': () =>
      t(
        'voice.ui.speechSegmentsAreBufferedUntilYouSayPoSendOrPoCancel',
        'speech segments are buffered until you say Po send or Po cancel.',
      ),
    'start autonomous capture from the modes, or dictate one message with the voice tool.': () =>
      t(
        'voice.ui.startAutonomousCaptureFromTheModesOrDictateOneMessageWithTheVoiceTool',
        'start autonomous capture from the modes, or dictate one message with the voice tool.',
      ),
    starting: () => t('voice.ui.starting', 'starting'),
    'still listening while it works out what you said.': () =>
      t('voice.ui.stillListeningWhileItWorksOutWhatYouSaid', 'still listening while it works out what you said.'),
    stopping: () => t('voice.ui.stopping', 'stopping'),
    talking: () => t('voice.ui.talking', 'talking'),
    'the microphone is open; it sends when you stop.': () =>
      t('voice.ui.theMicrophoneIsOpenItSendsWhenYouStop', 'the microphone is open; it sends when you stop.'),
    transcribing: () => t('voice.ui.transcribing', 'transcribing'),
    'turning what you said into text.': () =>
      t('voice.ui.turningWhatYouSaidIntoText', 'turning what you said into text.'),
    'waiting for the keyboard': () => t('voice.ui.waitingForTheKeyboard', 'waiting for the keyboard'),
  };
  return { ...view, label: messages[view.label]?.() ?? view.label, detail: messages[view.detail]?.() ?? view.detail };
}

export interface LiveVoicePresentationInput {
  /** Session currently being viewed (`null` on the host-global surface). */
  viewedSessionId: string | null;
  /** Session that owns the Live route, when known. */
  routeOwnerSessionId: string | null;
  /** Whether the viewed session's status explicitly reports `voice live:`. */
  routeReportsLive: boolean;
  /** Browser media state (host-global `sessionId: null` or session-scoped). */
  browserState?: {
    sessionId: string | null;
    phase: 'connecting' | 'connected' | 'conflict';
    realtime?: {
      connection: 'connecting' | 'connected' | 'closed' | 'failed';
      listening: boolean;
      speaking: boolean;
      muted: boolean;
      error?: string;
    };
    realtimeOutputInterrupted?: boolean;
  };
  /** True while a route transfer is in flight. */
  transferring?: boolean;
  /** Ephemeral caption state, already owner-stamped or null-owned by the global companion. */
  captionState?: {
    ownerSessionId: string | null;
    caption?: string;
    speaker?: 'user' | 'assistant';
    delegation: LiveVoiceState['delegation'];
  };
}

/**
 * Authoritative Live voice projection separating media connection, speech,
 * route ownership, delegation state, and owner-scoped ephemeral caption.
 * Missing `realtime` state never resolves to `connected`.
 */
export function deriveLiveVoicePresentation(input: LiveVoicePresentationInput): LiveVoicePresentation {
  const { viewedSessionId, routeOwnerSessionId, routeReportsLive, browserState, transferring, captionState } = input;
  const relevantMedia =
    viewedSessionId === null
      ? browserState?.sessionId === null
        ? browserState
        : undefined
      : browserState?.sessionId === viewedSessionId
        ? browserState
        : browserState?.sessionId === null
          ? browserState
          : undefined;
  const realtime = relevantMedia?.realtime;

  let media: LiveVoiceState['media'];
  if (relevantMedia?.phase === 'conflict') {
    media = 'unavailable';
  } else if (realtime?.connection === 'failed') {
    media = 'failed';
  } else if (realtime?.connection === 'closed') {
    media = 'closed';
  } else if (realtime?.connection === 'connected') {
    media = 'connected';
  } else if (realtime?.connection === 'connecting') {
    media = 'connecting';
  } else if (routeReportsLive || relevantMedia?.phase === 'connecting' || relevantMedia?.phase === 'connected') {
    media = 'connecting';
  } else {
    media = 'unavailable';
  }

  let speech: LiveVoiceState['speech'];
  if (media === 'connected' && realtime !== undefined) {
    if (relevantMedia?.realtimeOutputInterrupted === true) speech = 'interrupted';
    else if (realtime.speaking) speech = 'speaking';
    else if (realtime.muted) speech = 'muted';
    else if (realtime.listening) speech = 'listening';
  }

  let ownership: LiveVoicePresentation['ownership'];
  if (transferring === true) {
    ownership = 'transferring';
  } else if (relevantMedia?.phase === 'conflict') {
    ownership = 'other-device';
  } else if (viewedSessionId !== null && routeOwnerSessionId === viewedSessionId) {
    ownership = 'this-session';
  } else if (viewedSessionId !== null && routeReportsLive) {
    ownership = 'this-session';
  } else if (viewedSessionId !== null && browserState?.sessionId === viewedSessionId) {
    ownership = 'this-session';
  } else if (viewedSessionId !== null && routeOwnerSessionId !== null && routeOwnerSessionId !== viewedSessionId) {
    ownership = 'other-session';
  } else if (
    viewedSessionId !== null &&
    browserState?.sessionId === null &&
    browserState.realtime?.connection === 'connected' &&
    !routeReportsLive
  ) {
    ownership = 'other-session';
  } else {
    ownership = 'unknown';
  }

  if (ownership === 'this-session' && viewedSessionId !== null) {
    const captionAllowed =
      captionState !== undefined &&
      (captionState.ownerSessionId === viewedSessionId || captionState.ownerSessionId === null);
    const caption = captionAllowed ? captionState.caption : undefined;
    const delegation = captionAllowed ? captionState.delegation : 'idle';
    return {
      media,
      ...(speech === undefined ? {} : { speech }),
      delegation,
      ownership: 'this-session',
      sessionId: viewedSessionId,
      ...(caption === undefined ? {} : { caption }),
    };
  }

  return {
    media,
    ...(speech === undefined ? {} : { speech }),
    delegation: 'idle',
    ownership: ownership === 'this-session' ? 'unknown' : ownership,
  };
}
