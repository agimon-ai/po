import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { createNodePlatform, nodePrivateSpoolFiles } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import type { FastComputerUseOptions } from '../src/services/fastComputerUse';
import { whisperRuntimeFromSpool } from '../src/services/fileTurnSpool/sync';
import { createVoiceServer } from '../src/services/voiceServer';
import { testDirectEvents } from './support';

let transcribe: FastComputerUseOptions['transcribe'];
vi.mock(import('../src/services/fastComputerUse'), async (original) => {
  const actual = await original();
  return {
    ...actual,
    FastComputerUse: class extends actual.FastComputerUse {
      constructor(options: FastComputerUseOptions) {
        super(options);
        transcribe = options.transcribe;
      }
    },
  };
});

it('checks the configured computer sound adapter through the session host and honors denial', async () => {
  const host = {
    context: {
      repoRoot: '/work',
      sessionId: 'work',
      environment: {},
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: {},
      selection: {},
    },
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId: 'work' });
  const assertExecutable = vi.fn(() => {
    throw new Error('host denied computer sound executable');
  });
  const spoolFiles = { ...nodePrivateSpoolFiles, assertExecutable };
  const voice = createVoiceServer(
    host,
    broker,
    '/work',
    undefined,
    undefined,
    undefined,
    () => ({
      projectTrust: 'ask',
      voice: {
        mode: 'legacy',
        engine: 'whisper-cpp',
        adapters: { 'whisper-cpp': { binary: '/tools/whisper', model: { path: '/model.bin' } } },
      },
    }),
    undefined,
    createNodePlatform().env('/work'),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    whisperRuntimeFromSpool(spoolFiles),
    undefined,
    undefined,
    { spoolFiles },
  );
  try {
    await expect(transcribe('UklGRg==', new AbortController().signal)).rejects.toThrow(
      'host denied computer sound executable',
    );
    expect(assertExecutable).toHaveBeenCalledWith('/tools/whisper');
  } finally {
    await voice.close();
    broker.close();
  }
});
