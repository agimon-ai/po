import type { PoConfigContext } from '@agimon-ai/po-config';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { voiceGreetingMethod, voiceWorkCueMethod } from '../src/schemas/voiceGreeting';
import type { ClientNarrationSynthesizer } from '../src/services/clientMedia';
import { createCueMethods } from '../src/services/voiceServer/greeting';

function harness() {
  const synthesize = vi.fn<ClientNarrationSynthesizer['synthesize']>(async () => Buffer.alloc(320));
  const config = { voice: { autoCapture: { tts: { engine: 'macos-say', voice: 'Default', rate: 160 } } } };
  const state: { profileVoice?: { voice: string } } = {};
  const snapshot = () => ({ settings: config, harness: state }) as unknown as PoConfigContext;
  const lifetime = new AbortController();
  const registerMethod = vi.fn();
  const availability = { generation: 0 as number | undefined };
  const methods = createCueMethods({ synthesize }, snapshot, lifetime.signal, () => availability.generation);
  const host = { registerMethod } as unknown as PoServerHostService;
  methods.greetingMethod.register(host);
  methods.workCueMethod.register(host);
  const greet = registerMethod.mock.calls[0]![1];
  const work = registerMethod.mock.calls[1]![1];
  return { state, lifetime, synthesize, greet, work, availability, config };
}

const caller = { client: { instanceId: 'browser' } };

describe('session voice greeting', () => {
  it('renders only fixed phrases with profile overrides over configured TTS', async () => {
    const { state, synthesize, greet } = harness();
    state.profileVoice = { voice: 'Profile' };
    const result = await greet({ phrase: 1 }, caller);
    expect(Buffer.from(result.wav, 'base64').toString('ascii', 0, 4)).toBe('RIFF');
    expect(synthesize.mock.calls[0]![0]).toMatchObject({
      text: 'Welcome back.',
      config: { engine: 'macos-say', voice: 'Profile', rate: 160 },
    });
    delete state.profileVoice;
    await greet({ phrase: 2 }, caller);
    expect(synthesize.mock.calls[1]![0].config.voice).toBe('Default');
    expect(Check(voiceGreetingMethod.input, { phrase: 5 })).toBe(false);
    expect(Check(voiceGreetingMethod.input, { phrase: 1, text: 'override' })).toBe(false);
    await greet({ phrase: 0 }, {});
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('drops concurrent calls and cancelled results, including on session disposal', async () => {
    const { synthesize, greet, lifetime } = harness();
    const controller = new AbortController();
    const request = greet({ phrase: 0 }, { ...caller, signal: controller.signal });
    const duplicate = greet({ phrase: 3 }, caller);
    controller.abort();
    expect(await request).toEqual({});
    expect(await duplicate).toEqual({});
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0]![1].aborted).toBe(true);
    lifetime.abort();
    expect(await greet({ phrase: 4 }, caller)).toEqual({});
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('fails silently without a configured engine or on synthesis failure', async () => {
    const { synthesize, greet, config } = harness();
    synthesize.mockRejectedValueOnce(new Error('unavailable'));
    expect(await greet({ phrase: 1 }, caller)).toEqual({});
    Reflect.deleteProperty(config.voice, 'autoCapture');
    expect(await greet({ phrase: 1 }, caller)).toEqual({});
    expect(synthesize).toHaveBeenCalledTimes(1);
  });
});

const working = { cue: 'working' };

describe('session voice work cue', () => {
  it('accepts only a fixed cue and shares greeting synthesis and concurrency', async () => {
    const { state, work, greet, synthesize } = harness();
    expect(Check(voiceWorkCueMethod.input, working)).toBe(true);
    expect(Check(voiceWorkCueMethod.input, { ...working, text: 'activity' })).toBe(false);
    expect(Check(voiceWorkCueMethod.input, { cue: 'activity' })).toBe(false);
    state.profileVoice = { voice: 'Profile' };
    synthesize.mockResolvedValueOnce(Buffer.alloc(320, 1));
    const request = work(working, caller);
    expect(await greet({ phrase: 1 }, caller)).toEqual({});
    const wav = Buffer.from((await request).wav, 'base64');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.at(-1)).toBe(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0]![0]).toMatchObject({ text: "I'm working on it.", config: { voice: 'Profile' } });
  });

  it('stays silent without a client, available Voice or TTS', async () => {
    const { work, synthesize, availability, config } = harness();
    expect(await work(working, {})).toEqual({});
    availability.generation = undefined;
    expect(await work(working, caller)).toEqual({});
    availability.generation = 1;
    Reflect.deleteProperty(config.voice, 'autoCapture');
    expect(await work(working, caller)).toEqual({});
    expect(synthesize).not.toHaveBeenCalled();
  });

  it.each([undefined, 1])('drops synthesis after takeover (generation %s)', async (generation) => {
    const { work, availability, synthesize } = harness();
    const request = work(working, caller);
    availability.generation = generation;
    expect(await request).toEqual({});
    expect(synthesize).toHaveBeenCalledTimes(1);
  });
});
