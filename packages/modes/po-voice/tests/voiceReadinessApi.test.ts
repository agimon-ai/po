import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform, nodePrivateSpoolFiles } from '@agimon-ai/po-host-node';
import { afterEach, expect, it } from 'vitest';

import { whisperRuntimeFromSpool } from '../src/services/fileTurnSpool/sync';
import { createVoicePeerRelayState } from '../src/services/voicePeerRelay';
import { createVoiceReadinessApi } from '../src/services/voiceReadinessApi';

const testPath = createNodePlatform().path;

const voiceReadinessApi = createVoiceReadinessApi(createVoicePeerRelayState(testPath), async () => ({
  projectTrust: 'ask',
}));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('serves readiness at global scope and knows nothing about client microphones', async () => {
  const home = await mkdtemp(join(tmpdir(), 'voice-readiness-api-'));
  roots.push(home);
  const context = { homeDirectory: home, environment: {} } as Parameters<typeof voiceReadinessApi.start>[0];
  const api = voiceReadinessApi.start(context);
  const send = (path: string, method: string) => api.fetch(new Request(`http://voice${path}`, { method }));
  try {
    expect((await send('/readiness', 'GET')).status).toBe(200);
    // The browser owns its input now; these routes went with the preference store.
    expect((await send('/clients/browser', 'GET')).status).toBe(404);
    expect((await send('/clients/browser/inputs', 'PUT')).status).toBe(404);
    expect((await send('/missing', 'GET')).status).toBe(404);
  } finally {
    api.close();
  }
});

it('verifies production whisper readiness with injected spool WhisperRuntime and fails closed without one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'voice-readiness-prod-'));
  roots.push(root);
  const whisperBin = join(root, 'whisper-cli');
  const ffmpegBin = join(root, 'ffmpeg');
  const modelPath = join(root, 'model.bin');
  await writeFile(whisperBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(ffmpegBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(modelPath, 'model');
  const settings = async () => ({
    projectTrust: 'ask' as const,
    voice: {
      mode: 'legacy' as const,
      engine: 'whisper-cpp' as const,
      recorder: { binary: ffmpegBin },
      adapters: { 'whisper-cpp': { binary: whisperBin, model: { path: modelPath } } },
    },
  });
  const context = { homeDirectory: root, environment: {} } as Parameters<typeof voiceReadinessApi.start>[0];

  const readyApi = createVoiceReadinessApi(
    createVoicePeerRelayState(testPath),
    settings,
    whisperRuntimeFromSpool(nodePrivateSpoolFiles),
    { spoolFiles: nodePrivateSpoolFiles },
  ).start(context);
  const missingInfraApi = createVoiceReadinessApi(
    createVoicePeerRelayState(testPath),
    settings,
    whisperRuntimeFromSpool(nodePrivateSpoolFiles),
  ).start(context);
  const missingRuntimeApi = createVoiceReadinessApi(createVoicePeerRelayState(testPath), settings).start(context);
  try {
    const okResponse = await readyApi.fetch(new Request('http://voice/readiness', { method: 'GET' }));
    expect(okResponse.status).toBe(200);
    await expect(okResponse.json()).resolves.toMatchObject({
      configured: true,
      transcription: true,
      engine: 'whisper-cpp',
      mode: 'legacy',
    });

    const missingInfraResponse = await missingInfraApi.fetch(new Request('http://voice/readiness', { method: 'GET' }));
    expect(missingInfraResponse.status).toBe(200);
    await expect(missingInfraResponse.json()).resolves.toMatchObject({
      configured: true,
      transcription: false,
      error: expect.stringContaining('Executable resolution requires host filesystem access.'),
    });

    const failResponse = await missingRuntimeApi.fetch(new Request('http://voice/readiness', { method: 'GET' }));
    expect(failResponse.status).toBe(200);
    await expect(failResponse.json()).resolves.toMatchObject({
      configured: true,
      transcription: false,
      error: expect.stringContaining('Whisper transcription requires a host fs/path runtime.'),
    });
  } finally {
    readyApi.close();
    missingInfraApi.close();
    missingRuntimeApi.close();
  }
});
