import {
  CLIENT_DEFAULT_MICROPHONE,
  defineHostStore,
  runBrowserCallback,
  waitWithAbortSignal,
  type HostStore,
  type VoiceMicrophoneConstraints,
} from '@agimon-ai/po-core/web';

import { acquireBrowserMic, type BrowserMicLease } from './browserMicArbiter';
import { warnVoiceFrontend } from './voiceLogger';

/** The same processing, pinned to one input. */
function exactMicrophone(deviceId: string): VoiceMicrophoneConstraints {
  return {
    ...CLIENT_DEFAULT_MICROPHONE,
    audio: { ...CLIENT_DEFAULT_MICROPHONE.audio, deviceId: { exact: deviceId } },
  };
}

interface PreferenceMediaStream {
  getTracks(): Array<{ stop(): void }>;
}
const browser = globalThis as unknown as {
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  navigator: {
    mediaDevices: {
      enumerateDevices(): Promise<Array<AudioInput & { kind: string }>>;
      getUserMedia(constraints: VoiceMicrophoneConstraints): Promise<PreferenceMediaStream>;
    };
  };
};
interface AudioInput {
  deviceId: string;
  groupId: string;
  label: string;
}
interface MicrophoneState {
  inputs: AudioInput[];
  selection?: AbortController;
  /** Set only while the dialog is open. Autonomous capture is parked on this. */
  choice?: (deviceId: string | null, remember: boolean) => void;
  /** The answer given just before a call starts. The call takes it once instead of asking again. */
  answered?: { constraints: VoiceMicrophoneConstraints; at: number };
}
// The picker and the capturing lifecycle are independently bundled contributions.
declare global {
  var __poVoiceMicrophonePreferencesV2: HostStore<MicrophoneState> | undefined;
}
export const voiceMicrophone = (globalThis.__poVoiceMicrophonePreferencesV2 ??= defineHostStore<MicrophoneState>({
  inputs: [],
}));

const CHOICE_KEY = 'po.voice.microphone.v1';
/** An older answer belongs to a call that never opened its microphone. */
const ANSWER_MAX_AGE_MS = 60_000;

interface SavedChoice {
  /** null is a real answer: the user asked for the browser's own default. */
  deviceId: string | null;
  /** The inputs present when they answered. A different set earns a new question. */
  inputs: string[];
}

/** Local storage is user-writable, so a stored answer is parsed defensively. */
function readChoice(): SavedChoice | undefined {
  try {
    const raw = browser.localStorage.getItem(CHOICE_KEY);
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const { deviceId, inputs } = value as Partial<SavedChoice>;
    if (deviceId !== null && typeof deviceId !== 'string') return undefined;
    if (!Array.isArray(inputs) || inputs.some((id) => typeof id !== 'string')) return undefined;
    return { deviceId, inputs };
  } catch {
    return undefined;
  }
}

function writeChoice(choice: SavedChoice): void {
  try {
    browser.localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
  } catch {
    warnVoiceFrontend('Voice could not save the microphone choice. The current capture can still use it.');
  }
}

async function discover(signal?: AbortSignal): Promise<Array<AudioInput & { kind: string }>> {
  signal?.throwIfAborted();
  const discovery = Promise.resolve()
    .then(() => browser.navigator.mediaDevices.enumerateDevices())
    .catch(() => []);
  if (!signal) return discovery;
  // Enumeration can stall while the document is hidden. It never owns hardware.
  return waitWithAbortSignal(discovery, signal);
}

/** Physical inputs only: the `default` and `communications` aliases duplicate a real device. */
export async function refreshVoiceMicrophones(signal?: AbortSignal): Promise<AudioInput[]> {
  // Device discovery is optional. Capture still asks permission using the browser default.
  const devices = await discover(signal);
  signal?.throwIfAborted();
  const inputs = devices
    .filter(
      (input) =>
        input.kind === 'audioinput' &&
        input.deviceId &&
        input.deviceId !== 'default' &&
        input.deviceId !== 'communications',
    )
    .map(({ deviceId, groupId, label }) => ({ deviceId, groupId, label }));
  voiceMicrophone.update((state) => ({ ...state, inputs }));
  return inputs;
}

function askVoiceMicrophone(signal: AbortSignal): Promise<{ deviceId: string | null; remember: boolean }> {
  signal.throwIfAborted();
  return runBrowserCallback(({ resolve, reject }) => {
    const cancel = () => reject(signal.reason);
    const choice = (deviceId: string | null, remember: boolean) => {
      if (signal.aborted || voiceMicrophone.store.state.choice !== choice) return;
      voiceMicrophone.update((state) => ({ ...state, choice: undefined }));
      resolve({ deviceId, remember });
    };
    signal.addEventListener('abort', cancel, { once: true });
    voiceMicrophone.update((state) => ({ ...state, choice }));
    return () => signal.removeEventListener('abort', cancel);
  });
}

/** Unlike user Escape, teardown must never authorize a default capture. */
export function closeVoiceMicrophoneQuestion(): void {
  voiceMicrophone.store.state.selection?.abort();
}

async function probeInputs(signal: AbortSignal, held?: BrowserMicLease): Promise<AudioInput[]> {
  const devices = await discover(signal);
  signal.throwIfAborted();
  if (devices.some((input) => input.kind === 'audioinput' && input.label)) return refreshVoiceMicrophones(signal);
  const lease = held ?? acquireBrowserMic('probe', signal);
  try {
    return await lease.probe(
      () => browser.navigator.mediaDevices.getUserMedia(CLIENT_DEFAULT_MICROPHONE),
      () => refreshVoiceMicrophones(signal),
      signal,
    );
  } finally {
    if (!held) await lease.release();
  }
}

export async function voiceMicrophoneConstraints(
  parent?: AbortSignal,
  lease?: BrowserMicLease,
): Promise<VoiceMicrophoneConstraints> {
  parent?.throwIfAborted();
  closeVoiceMicrophoneQuestion();
  const { answered } = voiceMicrophone.store.state;
  if (answered) {
    voiceMicrophone.update((state) => ({ ...state, answered: undefined }));
    if (lease?.owner === 'live' && Date.now() - answered.at <= ANSWER_MAX_AGE_MS) return answered.constraints;
  }
  const selection = new AbortController();
  const { signal } = selection;
  const cancel = () => selection.abort();
  const clear = () => {
    if (voiceMicrophone.store.state.selection === selection)
      voiceMicrophone.update((state) => ({ ...state, selection: undefined, choice: undefined }));
  };
  parent?.addEventListener('abort', cancel, { once: true });
  signal.addEventListener('abort', clear, { once: true });
  try {
    voiceMicrophone.update((state) => ({ ...state, selection }));
    const inputs = await probeInputs(signal, lease);
    signal.throwIfAborted();
    if (inputs.length < 2) return CLIENT_DEFAULT_MICROPHONE;

    const present = inputs.map((input) => input.deviceId).sort();
    const saved = readChoice();
    if (saved !== undefined && saved.inputs.join() === present.join())
      return saved.deviceId === null ? CLIENT_DEFAULT_MICROPHONE : exactMicrophone(saved.deviceId);

    const { deviceId, remember } = await askVoiceMicrophone(signal);
    signal.throwIfAborted();
    if (remember) writeChoice({ deviceId, inputs: present });
    return deviceId === null ? CLIENT_DEFAULT_MICROPHONE : exactMicrophone(deviceId);
  } finally {
    parent?.removeEventListener('abort', cancel);
    signal.removeEventListener('abort', clear);
    clear();
  }
}

/**
 * Settles permission and the choice of input before a call starts. A call must connect within seconds, and a
 * person may take longer than that to answer.
 */
export async function chooseVoiceMicrophone(): Promise<void> {
  try {
    const constraints = await voiceMicrophoneConstraints();
    voiceMicrophone.update((state) => ({ ...state, answered: { constraints, at: Date.now() } }));
  } catch (error) {
    // Closing the question cancels the start. Any other failure is reported by the call when it opens the microphone.
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    warnVoiceFrontend(
      'The microphone could not be checked before the call:',
      error instanceof Error ? error.name : typeof error,
    );
  }
}
