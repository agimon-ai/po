import type { ModelPromptDefinition } from '@agimon-ai/po-core/modelPrompts';
import { describe, expect, it, vi } from 'vitest';

import { createModelPromptService } from '../src/services/modelPrompts';
import type { PromptLayers, PromptLayerStore } from '../src/services/promptLayers';

const LOCKED = 'Return raw JSON only.';
const def = (version = 1): ModelPromptDefinition<{ limit: number }> => ({
  id: 'test.prompt',
  version,
  description: 'Test.',
  variables: ['limit'],
  sample: { limit: 2 },
  defaultTemplate: 'Pick {{ limit }}.',
  locked: () => LOCKED,
});

function store(initial: PromptLayers) {
  let layers = initial;
  const writes: unknown[] = [];
  const value: PromptLayerStore = {
    read: async () => layers,
    write: async (...args) => {
      writes.push(args);
    },
  };
  return { value, writes, set: (next: PromptLayers) => (layers = next) };
}

describe('model prompt service', () => {
  it('registers with a disposer and lists status', async () => {
    const service = createModelPromptService({ layers: store({}).value, writable: true });
    const dispose = service.register([def()]);
    expect((await service.list()).map((s) => s.id)).toEqual(['test.prompt']);
    dispose();
    expect(await service.list()).toEqual([]);
    await expect(service.read('test.prompt')).rejects.toThrow(/Unknown prompt id/u);
  });

  it('keeps the higher version on a duplicate id and warns', async () => {
    const warn = vi.fn();
    const service = createModelPromptService({ layers: store({}).value, writable: true, warn });
    service.register([def(2)]);
    service.register([def(1)]);
    expect((await service.list())[0]?.version).toBe(2);
    expect(warn).toHaveBeenCalled();
  });

  it('composes host over workspace and reads only the default without a workspace layer', async () => {
    const layers = store({
      host: { path: 'h', hash: 'a', overrides: { 'test.prompt': { mode: 'replace', template: 'Host.' } } },
      workspace: { path: 'w', hash: 'b', overrides: { 'test.prompt': { mode: 'replace', template: 'Workspace.' } } },
    });
    const service = createModelPromptService({ layers: layers.value, writable: true });
    expect((await service.compose(def(), { limit: 1 })).text).toBe('Host.\n\n' + LOCKED);
    layers.set({ host: { path: 'h', hash: '', overrides: {} } });
    const plain = await service.compose(def(), { limit: 1 });
    expect(plain).toMatchObject({ source: 'default', text: 'Pick 1.\n\n' + LOCKED });
    service.register([def()]);
    const view = await service.read('test.prompt');
    expect(view.workspace).toBeUndefined();
    expect(view.lockedSample).toBe(LOCKED);
  });

  it('reports stale and invalid overrides in read and list', async () => {
    const service = createModelPromptService({
      layers: store({
        workspace: {
          path: 'w',
          hash: 'b',
          overrides: { 'test.prompt': { mode: 'append', template: '{{ nope }}', baseVersion: 1 } },
        },
      }).value,
      writable: true,
    });
    service.register([def(2)]);
    const [status] = await service.list();
    expect(status).toMatchObject({ source: 'workspace', stale: true });
    expect(status?.invalid).toMatch(/Unknown variables/u);
    const view = await service.read('test.prompt');
    expect(view.effective.source).toBe('fallback');
    expect(view.staleNote).toMatch(/version 1/u);
  });

  it('validates, stamps baseVersion and refuses writes on a host that cannot write', async () => {
    const layers = store({});
    const service = createModelPromptService({ layers: layers.value, writable: true });
    service.register([def(3)]);
    await expect(
      service.write('host', 'test.prompt', { mode: 'append', template: '{% include "x" %}' }, ''),
    ).rejects.toThrow();
    await service.write('workspace', 'test.prompt', { mode: 'append', template: 'More.' }, 'h1');
    expect(layers.writes).toEqual([
      ['workspace', 'test.prompt', { mode: 'append', template: 'More.', baseVersion: 3 }, 'h1'],
    ]);
    const readOnly = createModelPromptService({ layers: layers.value, writable: false });
    readOnly.register([def()]);
    expect(readOnly.writable).toBe(false);
    await expect(readOnly.write('host', 'test.prompt', null, '')).rejects.toThrow(/cannot write/u);
  });
});
