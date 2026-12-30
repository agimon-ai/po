import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-config', () => ({
  resolveVoiceConfig: (voice: { autoCapture?: { model?: string } }) => ({
    recorder: { binary: 'ffmpeg' },
    autoCapture: { model: voice.autoCapture?.model ?? 'voice-model' },
  }),
}));
vi.mock('../src/services/infrastructure', () => ({
  ExecutableResolver: class {
    resolve() {
      probes();
      return '/usr/bin/ffmpeg';
    }
  },
  SessionProcessSpawner: class {},
}));
vi.mock('../src/services/whisper', () => ({
  WhisperCppAdapter: class {},
  OpenAiWhisperAdapter: class {},
  MlxWhisperAdapter: class {},
  TranscriberRegistry: class {
    constructor() {
      registries();
    }
    select() {
      return { adapter: { engine: 'whisper-cpp' } };
    }
  },
}));

vi.mock('../src/services/voicePeerRelay', () => ({
  createVoicePeerRelayState: () => ({}),
  createVoicePeerRelayApi: () => ({ start: () => ({ close() {} }) }),
}));

import type { PoConfig } from '@agimon-ai/po-config';

import { createVoicePeerRelayState } from '../src/services/voicePeerRelay';
import { createVoiceReadiness } from '../src/services/voiceReadiness';
import { createVoiceReadinessApi } from '../src/services/voiceReadinessApi';

const testPath = createNodePlatform().path;

const reads = vi.fn<(signal: AbortSignal) => Promise<string | undefined>>();
const registries = vi.fn();
const probes = vi.fn();
function hostSettings(home: string) {
  return async (signal: AbortSignal): Promise<PoConfig> => {
    const source = (await reads(signal)) ?? home;
    if (source === '/unreadable') throw new Error('Unreadable Voice config.');
    if (source === '/configured') return { projectTrust: 'ask', voice: { mode: 'live' } };
    if (source === '/legacy') return { projectTrust: 'ask', voice: {} };
    return { projectTrust: 'ask' };
  };
}

function readiness(home: string) {
  return createVoiceReadiness({ PATH: '/usr/bin' }, new AbortController().signal, hostSettings(home));
}

describe('voiceReadiness', () => {
  it('reports an actionable result when Voice has not been configured', async () => {
    await expect(readiness('/home')()).resolves.toEqual({
      configured: false,
      transcription: false,
      error: 'Configure Voice in settings before starting capture.',
    });
  });

  it('returns configuration errors as failed readiness', async () => {
    await expect(readiness('/unreadable')()).resolves.toEqual({
      configured: true,
      transcription: false,
      error: 'Unreadable Voice config.',
    });
  });

  it('reports the selected engine and explicit mode when local dependencies are ready', async () => {
    await expect(readiness('/configured')()).resolves.toEqual({
      configured: true,
      transcription: true,
      engine: 'whisper-cpp',
      mode: 'live',
      correctionModel: 'voice-model',
    });
  });

  it('accepts a tier name in voice.autoCapture.model and reports it as correctionModel', async () => {
    const tierReadiness = createVoiceReadiness({ PATH: '/usr/bin' }, new AbortController().signal, () => ({
      projectTrust: 'ask',
      voice: { mode: 'legacy', autoCapture: { model: 'standard', tts: { engine: 'macos-say' } } },
    }));
    await expect(tierReadiness()).resolves.toMatchObject({
      configured: true,
      transcription: true,
      correctionModel: 'standard',
    });
  });
  it('uses the legacy mode default and stringifies non-Error failures', async () => {
    await expect(readiness('/legacy')()).resolves.toMatchObject({
      mode: 'legacy',
      transcription: true,
    });
    // Simulate a foreign provider that rejects without an Error object.
    reads.mockRejectedValueOnce('Unreadable Voice config string.');
    await expect(readiness('/configured')()).resolves.toEqual({
      configured: true,
      transcription: false,
      error: 'Unreadable Voice config string.',
    });
  });
});

it('shares only overlapping readiness requests', async () => {
  registries.mockClear();
  reads.mockClear();
  probes.mockClear();
  const api = createVoiceReadinessApi(createVoicePeerRelayState(testPath), hostSettings('/configured'));
  const handler = api.start({ homeDirectory: '/configured', environment: {} } as Parameters<typeof api.start>[0]);
  const check = async () => handler.fetch(new Request('http://voice/readiness'));
  try {
    expect(registries).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    await Promise.all(Array.from({ length: 20 }, check));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(probes).toHaveBeenCalledTimes(1);
    await check();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(probes).toHaveBeenCalledTimes(2);
    expect(registries).toHaveBeenCalledTimes(1);
  } finally {
    handler.close();
  }
});

it('rechecks failed probes and configuration and isolates concurrent owners', async () => {
  const first = readiness('/configured');
  const second = readiness('/legacy');
  const results = await Promise.all([first(), second()]);
  expect(results).toMatchObject([{ mode: 'live' }, { mode: 'legacy' }]);
  probes.mockImplementationOnce(() => {
    throw new Error('Missing ffmpeg');
  });
  await expect(first()).resolves.toMatchObject({ transcription: false, error: 'Missing ffmpeg' });
  reads.mockResolvedValueOnce('/legacy');
  await expect(first()).resolves.toMatchObject({ transcription: true, mode: 'legacy' });
});

it('shares concurrent injected session snapshots without disk reads and refreshes after completion', async () => {
  reads.mockClear();
  const load = vi.fn(() => ({ projectTrust: 'ask' as const, voice: { mode: 'live' as const } }));
  const lifetime = new AbortController();
  const check = createVoiceReadiness(undefined, lifetime.signal, load);
  expect(load).not.toHaveBeenCalled();
  await expect(Promise.all([check(), check()])).resolves.toMatchObject([{ mode: 'live' }, { mode: 'live' }]);
  expect(load).toHaveBeenCalledTimes(1);
  await check();
  expect(load).toHaveBeenCalledTimes(2);
  lifetime.abort();
  await expect(check()).rejects.toThrow();
  expect(reads).not.toHaveBeenCalled();
});

it('cancels pending reads only on owner close and suppresses late probes', async () => {
  probes.mockClear();
  reads.mockClear();
  let release!: (home: string) => void;
  const held = new Promise<string>((resolve) => {
    release = resolve;
  });
  reads.mockReturnValueOnce(held);
  const api = createVoiceReadinessApi(createVoicePeerRelayState(testPath), hostSettings('/configured'));
  const handler = api.start({ homeDirectory: '/configured', environment: {} } as Parameters<typeof api.start>[0]);
  const caller = new AbortController();
  const first = handler.fetch(new Request('http://voice/readiness', { signal: caller.signal }));
  const second = handler.fetch(new Request('http://voice/readiness'));
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  const signal = reads.mock.calls[0]![0];
  caller.abort();
  expect(signal.aborted).toBe(false);
  handler.close();
  expect(signal.aborted).toBe(true);
  const outcomes = await Promise.allSettled([first, second]);
  expect(outcomes.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  release('/configured');
  await held;
  await Promise.resolve();
  expect(probes).not.toHaveBeenCalled();
});
