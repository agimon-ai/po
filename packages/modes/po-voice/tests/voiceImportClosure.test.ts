import { globSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path, { relative, sep, isAbsolute } from 'node:path';

import { Rolldown } from 'tsdown';
import { expect, it, vi } from 'vitest';

import { createVoiceServerDependencies as createNodeVoiceServerDependencies } from '../src/services/voiceServer/sync';
import { createVoiceServerDependencies } from '../src/services/voiceServer/sync.edge';

async function closure(edge: boolean) {
  const modules = new Set<string>();
  const input = globSync('src/**/*.edge.ts').map((file) => (edge ? file : file.replace('.edge.ts', '.ts')));
  if (!edge) input.push('src/services/voiceWorker/sync.ts');
  await Rolldown.build({
    input,
    write: false,
    platform: edge ? 'neutral' : 'node',
    resolve: { extensions: [...(edge ? ['.edge.ts', '.edge.tsx'] : []), '.ts', '.tsx', '.mjs', '.js', '.json'] },
    external: (id, importer) => {
      if (edge && isBuiltin(id)) throw new Error(`Edge entry imports ${id} from ${importer}`);
      return !!importer && !id.startsWith('.') && !isAbsolute(id);
    },
    plugins: [
      {
        name: 'voice-import-closure',
        moduleParsed({ id }) {
          modules.add(relative(process.cwd(), id).replaceAll(sep, '/'));
        },
      },
    ],
  });
  return modules;
}

it('keeps the worker pipeline and host infrastructure out of every edge entry graph', async () => {
  const node = await closure(false);
  const edge = await closure(true);
  expect(edge).toContain('src/services/voiceServer/sync.edge.ts');
  for (const file of [
    'src/services/voiceWorkerPipeline/sync.ts',
    'src/services/infrastructure/index.ts',
    'src/services/voiceServer/sync.ts',
  ]) {
    expect(node).toContain(file);
    expect(edge).not.toContain(file);
  }
});

it('disables Live even when edge speech services are provided', () => {
  const dependencies = createVoiceServerDependencies({
    homeDirectory: '/home',
    sessionId: 'edge',
    repoRoot: '/workspace',
    environment: {},
    media: {} as Parameters<typeof createVoiceServerDependencies>[0]['media'],
    speech: { transcription: { transcribe: vi.fn() }, narration: { synthesize: vi.fn() } },
    load: vi.fn(),
    readinessSignal: new AbortController().signal,
  });
  expect(dependencies.supportsLive).toBe(false);
});

it('resolves voice server spoolDirectory from injected path and leaves it empty without path', () => {
  const baseInput = {
    homeDirectory: '/home/user',
    sessionId: 'session-1',
    repoRoot: '/workspace',
    environment: {},
    media: {} as Parameters<typeof createNodeVoiceServerDependencies>[0]['media'],
    load: vi.fn(),
    readinessSignal: new AbortController().signal,
  };
  const withPath = createNodeVoiceServerDependencies({ ...baseInput, path });
  const withoutPath = createNodeVoiceServerDependencies(baseInput);
  expect(withPath.spoolDirectory).toBe(path.join('/home/user', '.po', 'voice', 'spool', 'session-1'));
  expect(withoutPath.spoolDirectory).toBe('');
});
