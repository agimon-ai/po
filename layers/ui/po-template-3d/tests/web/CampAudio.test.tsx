// @vitest-environment jsdom
import { act, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { campAmbience, campProximity, openCampAudio } from '../../src/extensions/(frontend)/template/_scene/campAudio';
import { requestCampSpeech } from '../../src/extensions/(frontend)/template/_scene/campSpeech';
import { useCampAudio } from '../../src/extensions/(frontend)/template/_scene/useCampAudio';
vi.mock('../../src/extensions/(frontend)/template/_scene/campSpeech', () => ({ requestCampSpeech: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
function source() {
  return {
    buffer: null as AudioBuffer | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
}
class Sound {
  state = 'running';
  sources: ReturnType<typeof source>[] = [];
  currentTime = 2;
  gains: ReturnType<typeof vi.fn>[] = [];
  createBuffer(channels: number, length: number) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { getChannelData: (index: number) => data[index] };
  }
  createGain() {
    const setTargetAtTime = vi.fn();
    this.gains.push(setTargetAtTime);
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { setTargetAtTime } };
  }
  createBufferSource() {
    const s = source();
    this.sources.push(s);
    return s;
  }
  decodeAudioData = vi.fn(async () => ({}));
  resume = vi.fn(async () => {
    this.state = 'running';
  });
  suspend = vi.fn(async () => {
    this.state = 'suspended';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
}
function installAudio() {
  const sound = new Sound();
  vi.stubGlobal(
    'AudioContext',
    class {
      constructor() {
        return sound;
      }
    },
  );
  return sound;
}

it('suspends a still-running context when closing fails', async () => {
  const sound = installAudio();
  sound.close.mockRejectedValueOnce(new Error('close failed'));
  openCampAudio().close();
  await vi.waitFor(() => expect(sound.state).toBe('suspended'));
  expect(sound.sources[0].disconnect).toHaveBeenCalledOnce();
  expect(sound.suspend).toHaveBeenCalledOnce();
});

it('reports both cleanup failures if the browser also rejects suspension', async () => {
  const sound = installAudio();
  const report = vi.fn();
  vi.stubGlobal('reportError', report);
  const closeError = new Error('close failed');
  const suspendError = new Error('suspend failed');
  sound.close.mockRejectedValueOnce(closeError);
  sound.suspend.mockRejectedValueOnce(suspendError);
  openCampAudio().close();
  await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
  expect(report.mock.calls[0][0]).toBeInstanceOf(AggregateError);
  expect(report.mock.calls[0][0].errors).toEqual([closeError, suspendError]);
});

it('follows the nearest fire in world coordinates across camera rotation, zoom and chat offsets', () => {
  const view = {
    scale: 20,
    ox: 0,
    oy: 0,
    sin: 0,
    cos: 1,
    fires: [
      { x: 0, z: 0 },
      { x: 36, z: 0 },
    ],
  };
  expect(campProximity(view, 0, 0)).toBe(1);
  expect(campProximity(view, 200, 0)).toBeCloseTo(0.5);
  expect(campProximity(view, 360, 0)).toBe(0);
  expect(campProximity({ ...view, ox: -720 }, 0, 0)).toBe(1);
  expect(campProximity({ ...view, sin: 1, cos: 0, scale: 10, ox: 40, oy: -280 }, 40, -100)).toBe(1);
  expect(campProximity({ ...view, fires: [] }, 0, 100)).toBeCloseTo(0.5);
});

it('fades out the fire between camps and brings it back without restarting playback', () => {
  const sound = installAudio();
  const player = openCampAudio();
  const [, wild, fire] = sound.gains;
  player.setProximity(0);
  expect(fire).toHaveBeenLastCalledWith(0, 2, expect.any(Number));
  expect(wild).toHaveBeenLastCalledWith(1, 2, expect.any(Number));
  player.setProximity(1);
  expect(fire).toHaveBeenLastCalledWith(1, 2, expect.any(Number));
  expect(wild.mock.calls.at(-1)?.[0]).toBeLessThan(0.4);
  expect(sound.sources).toHaveLength(3);
  player.close();
  for (const source of sound.sources) {
    expect(source.start).toHaveBeenCalledOnce();
    expect(source.stop).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
  }
});

it('schedules one bird or cricket phrase at a time and cancels the next call on mute', () => {
  const sound = installAudio();
  const player = openCampAudio();
  const first = sound.sources[2];
  expect(first.start.mock.calls[0][0]).toBeGreaterThanOrEqual(sound.currentTime + 2);
  sound.currentTime += 6;
  first.onended!();
  expect(first.disconnect).toHaveBeenCalledOnce();
  expect(sound.sources).toHaveLength(4);
  const next = sound.sources[3];
  expect(next.start.mock.calls[0][0]).toBeGreaterThanOrEqual(sound.currentTime + 2);
  // Crickets have several short pulses, birds have longer continuous whistles.
  function longestNote(node: ReturnType<typeof source>) {
    let run = 0,
      longest = 0;
    for (const sample of node.buffer!.getChannelData(0)) {
      run = sample === 0 ? 0 : run + 1;
      longest = Math.max(longest, run);
    }
    return longest;
  }
  const lengths = [longestNote(first), longestNote(next)].sort((a, b) => a - b);
  expect(lengths[0]).toBeGreaterThan(0);
  expect(lengths[0]).toBeLessThanOrEqual(1600);
  expect(lengths[1]).toBeGreaterThan(1600);
  const lateEnd = next.onended!;
  player.close();
  expect(next.stop).toHaveBeenCalledOnce();
  expect(next.onended).toBeNull();
  lateEnd();
  expect(sound.sources).toHaveLength(4);
});

it('keeps the wind low and fades both ends of the local sound bed', () => {
  const data = campAmbience(new Sound() as unknown as AudioContext).getChannelData(0);
  expect(Math.abs(data[0]) + Math.abs(data[data.length - 1])).toBe(0);
  const rms = Math.sqrt(data.reduce((sum, value) => sum + value * value, 0) / data.length);
  expect(rms).toBeGreaterThan(0.001);
  expect(rms).toBeLessThan(0.006);
  expect(data.every(Number.isFinite)).toBe(true);
});
it('plays a single configured work cue per transition and drops stale, dormant and unavailable audio', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const sound = installAudio();
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const speech = vi.mocked(requestCampSpeech);
  const wav = { arrayBuffer: async () => new ArrayBuffer(8) } as Blob;
  speech.mockResolvedValue(wav);
  const el = document.createElement('div');
  const root = createRoot(el);
  let control!: ReturnType<typeof useCampAudio>;
  function Camp({ id, idle, dormant }: { id: string; idle: boolean; dormant: boolean }) {
    const floor = useRef<HTMLDivElement>(null);
    const current = useCampAudio({ floor, selectedId: id, idle, dormant, ready: true, covered: false });
    useLayoutEffect(() => {
      control = current;
    });
    return (
      <div ref={floor}>
        <nav data-po-region="controls">
          <button aria-label="Voice" data-voice-phase="idle" />
        </nav>
      </div>
    );
  }
  const render = (id: string, idle = false, dormant = false) =>
    act(() => root.render(<Camp id={id} idle={idle} dormant={dormant} />));
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
  try {
    render('A');
    await wait();
    render('A', true);
    act(() => control.toggle());
    act(() => control.choose('B', true));
    render('B', true, true);
    await wait();
    expect(speech).not.toHaveBeenCalled();
    render('B');
    await wait();
    expect(speech).toHaveBeenCalledWith('B', 'working', expect.any(AbortSignal));
    expect(control.speaking).toBe('B');
    act(() => sound.sources[3].onended!());
    render('B');
    await wait();
    expect(speech).toHaveBeenCalledOnce();
    render('B', true);
    speech.mockResolvedValueOnce(null);
    render('B');
    await wait();
    expect(control.speaking).toBeNull();
    expect(speech).toHaveBeenCalledTimes(2);
    let finish!: (blob: Blob) => void;
    speech.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render('C');
    await wait();
    render('D', true);
    expect(speech.mock.calls[2][2].aborted).toBe(true);
    finish(wav);
    await wait();
    expect(sound.decodeAudioData).toHaveBeenCalledOnce();
    render('D');
    await wait();
    render('D', true);
    expect(sound.sources[4].stop).toHaveBeenCalledOnce();
    render('D');
    await wait();
    await act(async () => {
      el.querySelector('button')!.dataset.voicePhase = 'recording';
    });
    expect(sound.sources[5].stop).toHaveBeenCalledOnce();
    await act(async () => {
      el.querySelector('button')!.dataset.voicePhase = 'idle';
    });
    await wait();
    expect(speech).toHaveBeenCalledTimes(5);
    act(() => control.toggle());
    act(() => control.toggle());
    await wait();
    expect(control.speaking).toBe('D');
    act(() => control.toggle());
    expect(sound.sources.at(-1)!.stop).toHaveBeenCalledOnce();
    // Camp sound only requests fixed cues. Voice owns reply activation and capture.
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});
it('requires opt in, explicit idle selection and attachment; cancels on work, voice activity and mute', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const sound = installAudio();
  const speech = vi.mocked(requestCampSpeech);
  speech.mockResolvedValue({ arrayBuffer: async () => new ArrayBuffer(0) } as Blob);
  const el = document.createElement('div');
  const root = createRoot(el);
  let control!: ReturnType<typeof useCampAudio>;
  function Camp({ id, idle, ready }: { id: string; idle: boolean; ready: boolean }) {
    const floor = useRef<HTMLDivElement>(null);
    const current = useCampAudio({ floor, selectedId: id, idle, ready, covered: false });
    useLayoutEffect(() => {
      control = current;
    });
    return (
      <div ref={floor}>
        <footer>
          <button aria-label="Dictate" data-voice-phase="idle" />
        </footer>
        <nav data-po-region="controls">
          <button aria-label="Hands-free voice" data-voice-phase="idle" />
        </nav>
      </div>
    );
  }
  const render = (id: string, idle = true, ready = true) =>
    act(() => root.render(<Camp id={id} idle={idle} ready={ready} />));
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  try {
    render('A');
    expect(sound.sources).toHaveLength(0);
    act(() => control.toggle());
    await wait();
    expect(sound.sources).toHaveLength(3);
    act(() => control.choose('B', false));
    render('B');
    await wait();
    act(() => control.choose('C', true));
    render('C', true, false);
    await wait();
    expect(speech).not.toHaveBeenCalled();
    render('C');
    await wait();
    expect(control.speaking).toBe('C');
    expect(speech.mock.calls[0][0]).toBe('C');
    render('C', false);
    expect(control.speaking).toBeNull();
    expect(sound.sources[3].stop).toHaveBeenCalled();
    act(() => control.choose('D', true));
    render('D');
    await wait();
    expect(speech.mock.calls[1][1]).not.toBe(speech.mock.calls[0][1]);
    await act(async () => {
      el.querySelector('button')!.dataset.voicePhase = 'recording';
    });
    expect(sound.suspend).toHaveBeenCalled();
    expect(control.speaking).toBeNull();
    await act(async () => {
      el.querySelector('button')!.dataset.voicePhase = 'idle';
    });
    await wait();
    expect(speech).toHaveBeenCalledTimes(2);
    speech.mockImplementation(() => new Promise(() => {}));
    act(() => control.choose('E', true));
    render('E');
    await wait();
    render('E', true, false);
    expect(speech.mock.calls[2][2].aborted).toBe(true);
    render('E');
    await wait();
    expect(speech).toHaveBeenCalledTimes(3);
    act(() => control.toggle());
    expect(sound.close).toHaveBeenCalledOnce();
    expect(sound.sources[0].stop).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});
