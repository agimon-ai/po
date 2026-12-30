import { describe, expect, it } from 'vitest';

import {
  presetOwnedEntries,
  workflowSessionSelection,
  type EdgePresets,
} from '../src/composition/workflowSessionSelection';

const presets: EdgePresets = {
  layers: { web: { packages: ['@agimon-ai/po-browse'] } },
  preset: { dev: { layers: ['web'] } },
};

describe('workflowSessionSelection', () => {
  it('seeds requested modes into the mode state a cloud workflow session reads', () => {
    expect(workflowSessionSelection({ preset: 'dev', modes: ['plan', 'help'] }, presets)).toEqual({
      preset: 'dev',
      activeLayers: ['web'],
      domains: [],
      state: { mode: ['plan', 'help'] },
    });
    expect(workflowSessionSelection(undefined)).toMatchObject({
      preset: 'default',
      activeLayers: [],
      state: { mode: [] },
    });
  });

  it('refuses a preset presets.yaml does not define', () => {
    expect(() => workflowSessionSelection({ preset: 'missing' }, presets)).toThrow("Preset 'missing' is not defined");
    expect(() => workflowSessionSelection({ preset: 'dev' })).toThrow("Preset 'dev' is not defined");
  });
});

describe('presetOwnedEntries', () => {
  it('gives a layer package to the presets naming its layer and a fixed package to every preset', () => {
    const base = [{ preset: 'default', layer: 'default' }];
    const [browse, task] = presetOwnedEntries(
      [
        { packageName: '@agimon-ai/po-browse', owners: base },
        { packageName: '@agimon-ai/po-task', owners: base },
      ],
      { ...presets, preset: { ...presets.preset, lean: { layers: [] } } },
    );
    expect(browse!.owners).toEqual([...base, { preset: 'dev', layer: 'web' }, { preset: 'lean', layer: 'web' }]);
    expect(task!.owners).toEqual([...base, { preset: 'dev', layer: 'default' }, { preset: 'lean', layer: 'default' }]);
  });
});
