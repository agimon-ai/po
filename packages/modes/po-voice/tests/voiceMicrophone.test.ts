import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireBrowserMic } from '../src/extensions/workspaces/sessions/(frontend)/_lib/browserMicArbiter';
import {
  chooseVoiceMicrophone,
  closeVoiceMicrophoneQuestion,
  voiceMicrophone,
  voiceMicrophoneConstraints,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMicrophoneStore';

const built = { deviceId: 'built-in', groupId: 'internal', label: 'MacBook microphone' };
const usb = { deviceId: 'usb', groupId: 'external', label: 'USB microphone' };

let store: Record<string, string>;

function stubBrowser(inputs: Array<typeof built>): void {
  store = {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
  });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: async () => inputs.map((input) => ({ ...input, kind: 'audioinput' })),
      getUserMedia: async () => ({ getTracks: () => [] }),
    },
  });
}

/**
 * Waits for the call to park on the dialog. A call that answers itself never sets
 * `choice`, so this throwing is the assertion that the question was asked at all.
 */
async function untilAsked(): Promise<(deviceId: string | null, remember: boolean) => void> {
  for (let tick = 0; tick < 50; tick += 1) {
    const choice = voiceMicrophone.store.state.choice;
    if (choice !== undefined) return choice;
    await Promise.resolve();
  }
  throw new Error('The microphone question was never asked.');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  voiceMicrophone.reset();
});

describe('browser microphone selection', () => {
  it('still requests permission when device discovery is unsupported', async () => {
    stubBrowser([]);
    const stop = vi.fn();
    const capture = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => {
          throw new DOMException('Not supported', 'NotSupportedError');
        }),
        getUserMedia: capture,
      },
    });
    expect((await voiceMicrophoneConstraints()).audio.deviceId).toBeUndefined();
    expect(capture).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('does not hide a microphone permission refusal behind the discovery fallback', async () => {
    stubBrowser([]);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => {
          throw new Error('unsupported');
        }),
        getUserMedia: vi.fn(async () => {
          throw new DOMException('Permission denied', 'NotAllowedError');
        }),
      },
    });
    await expect(voiceMicrophoneConstraints()).rejects.toThrow('Permission denied');
  });

  it('uses the client default when the browser reports one input', async () => {
    stubBrowser([built]);
    expect(await voiceMicrophoneConstraints()).toEqual({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    expect(voiceMicrophone.store.state.choice).toBeUndefined();
    expect(store['po.voice.microphone.v1']).toBeUndefined();
  });

  it('asks which input to open when several exist and no answer is saved', async () => {
    stubBrowser([built, usb]);
    const constraints = voiceMicrophoneConstraints();
    (await untilAsked())('usb', true);
    expect(await constraints).toEqual({
      audio: {
        deviceId: { exact: 'usb' },
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    expect(voiceMicrophone.store.state.choice).toBeUndefined();
  });

  it('does not ask again until the set of inputs changes', async () => {
    stubBrowser([built, usb]);
    const first = voiceMicrophoneConstraints();
    (await untilAsked())('usb', true);
    await first;

    expect(await voiceMicrophoneConstraints()).toMatchObject({ audio: { deviceId: { exact: 'usb' } } });
    expect(voiceMicrophone.store.state.choice).toBeUndefined();

    stubBrowser([built, usb, { deviceId: 'headset', groupId: 'bt', label: 'Headset' }]);
    const third = voiceMicrophoneConstraints();
    (await untilAsked())('headset', true);
    expect(await third).toMatchObject({ audio: { deviceId: { exact: 'headset' } } });
  });

  it('uses an answer given before the call once, and only for that call', async () => {
    stubBrowser([built, usb]);
    const chosen = chooseVoiceMicrophone();
    (await untilAsked())('usb', false);
    await chosen;
    const live = acquireBrowserMic('live');
    try {
      expect(await voiceMicrophoneConstraints(undefined, live)).toMatchObject({
        audio: { deviceId: { exact: 'usb' } },
      });
      expect(voiceMicrophone.store.state.choice).toBeUndefined();
      const again = voiceMicrophoneConstraints(undefined, live);
      (await untilAsked())(null, false);
      expect((await again).audio.deviceId).toBeUndefined();
    } finally {
      await live.release();
    }
  });

  it('asks again when the answer is old or meant for a call that Daily Work did not start', async () => {
    stubBrowser([built, usb]);
    const now = vi.spyOn(Date, 'now');
    for (const [later, owner] of [
      [60_001, 'live'],
      [0, 'daily'],
    ] as const) {
      now.mockReturnValue(1_000);
      const chosen = chooseVoiceMicrophone();
      (await untilAsked())('usb', false);
      await chosen;
      now.mockReturnValue(1_000 + later);
      const lease = acquireBrowserMic(owner);
      const constraints = voiceMicrophoneConstraints(undefined, lease);
      (await untilAsked())(null, false);
      expect((await constraints).audio.deviceId).toBeUndefined();
      expect(voiceMicrophone.store.state.answered).toBeUndefined();
      await lease.release();
    }
  });

  it('cancels the start when the question is closed, and leaves other failures to the call', async () => {
    stubBrowser([built, usb]);
    const closed = chooseVoiceMicrophone();
    await untilAsked();
    closeVoiceMicrophoneQuestion();
    await expect(closed).rejects.toMatchObject({ name: 'AbortError' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => {
          throw new DOMException('Denied', 'NotAllowedError');
        },
      },
    });
    await expect(chooseVoiceMicrophone()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'NotAllowedError');
    expect(voiceMicrophone.store.state.answered).toBeUndefined();
  });

  it('takes escape as the browser default for one activation only', async () => {
    stubBrowser([built, usb]);
    const dismissed = voiceMicrophoneConstraints();
    (await untilAsked())(null, false);
    expect((await dismissed).audio.deviceId).toBeUndefined();
    expect(store['po.voice.microphone.v1']).toBeUndefined();

    const asked = voiceMicrophoneConstraints();
    (await untilAsked())(null, true);
    await asked;

    expect((await voiceMicrophoneConstraints()).audio.deviceId).toBeUndefined();
    expect(voiceMicrophone.store.state.choice).toBeUndefined();
  });

  it('keeps the selected input when preference storage is blocked', async () => {
    stubBrowser([built, usb]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const blocked = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('private details');
    });
    try {
      const constraints = voiceMicrophoneConstraints();
      (await untilAsked())('usb', true);
      expect(await constraints).toMatchObject({ audio: { deviceId: { exact: 'usb' } } });
      expect(warn).toHaveBeenCalledWith(
        'Voice could not save the microphone choice. The current capture can still use it.',
      );
    } finally {
      blocked.mockRestore();
      warn.mockRestore();
    }
  });

  it('ignores a corrupt saved choice rather than throwing', async () => {
    stubBrowser([built, usb]);
    for (const raw of ['{', '{"deviceId":42,"inputs":[]}', '{"deviceId":null}', 'null']) {
      store['po.voice.microphone.v1'] = raw;
      const constraints = voiceMicrophoneConstraints();
      (await untilAsked())(null, false);
      await constraints;
    }
  });

  it('cancels on supersession or programmatic close without persisting stale answers', async () => {
    stubBrowser([built, usb]);
    const first = voiceMicrophoneConstraints();
    const stale = await untilAsked();
    const second = voiceMicrophoneConstraints();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const current = await untilAsked();
    stale('usb', true);
    expect(voiceMicrophone.store.state.choice).toBe(current);
    closeVoiceMicrophoneQuestion();
    current('usb', true);
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(voiceMicrophone.store.state.choice).toBeUndefined();
    expect(store).toEqual({});
  });

  it('stops permission tracks before parking on a choice under the Live lease', async () => {
    const lease = acquireBrowserMic('live');
    const controller = new AbortController();
    const stop = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValue([built, usb].map((input) => ({ ...input, kind: 'audioinput' }))),
        getUserMedia: async () => ({ getTracks: () => [{ stop }] }),
      },
    });
    const choosing = voiceMicrophoneConstraints(controller.signal, lease);
    await untilAsked();
    expect(stop).toHaveBeenCalledOnce();
    expect(() => acquireBrowserMic('manual')).toThrow(/already in use/);
    controller.abort();
    await expect(choosing).rejects.toMatchObject({ name: 'AbortError' });
    await lease.release();
  });

  it('holds the slot through late permission and never opens the cancelled dialog', async () => {
    const stop = vi.fn();
    let grant!: () => void;
    const permission = new Promise<void>((resolve) => {
      grant = resolve;
    });
    const getUserMedia = vi.fn(async () => {
      await permission;
      return { getTracks: () => [{ stop }] };
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: async () => [] } });
    const choosing = voiceMicrophoneConstraints();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    closeVoiceMicrophoneQuestion();
    expect(() => acquireBrowserMic('manual')).toThrow(/already in use/);
    grant();
    await expect(choosing).rejects.toMatchObject({ name: 'AbortError' });
    expect(stop).toHaveBeenCalledOnce();
    expect(voiceMicrophone.store.state.choice).toBeUndefined();
    await acquireBrowserMic('daily').release();
  });

  it('releases the probe when discovery stalls after a permission grant', async () => {
    const stop = vi.fn();
    const enumerateDevices = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices,
        getUserMedia: async () => ({ getTracks: () => [{ stop }] }),
      },
    });
    const choosing = voiceMicrophoneConstraints();
    await vi.waitFor(() => expect(enumerateDevices).toHaveBeenCalledTimes(2));
    closeVoiceMicrophoneQuestion();
    await expect(choosing).rejects.toMatchObject({ name: 'AbortError' });
    expect(stop).toHaveBeenCalledOnce();
    await acquireBrowserMic('manual').release();
  });
});
