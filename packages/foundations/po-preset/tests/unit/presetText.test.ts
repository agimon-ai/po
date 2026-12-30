import type { PresetsConfig } from '@agimon-ai/po-config/presets';
import { describe, expect, it } from 'vitest';

import {
  applySummary,
  errorMessage,
  presetItems,
  presetOptionLabel,
  presetSummary,
  optionName,
} from '../../src/services/presetText';

const config: PresetsConfig = {
  defaultPreset: 'copilot',
  layers: { team: { baseDirectory: '/repo' }, plan: { baseDirectory: '/repo' } },
  preset: {
    minimal: { description: 'Lean preset.', layers: ['team'] },
    copilot: { description: 'Full mode.', layers: ['team', 'plan'] },
  },
};

describe('preset picker text', () => {
  it('lists modes with their description, falling back for an undescribed one', () => {
    expect(presetItems(config, ['minimal', 'ghost'])).toEqual([
      { value: 'minimal', label: 'minimal', description: 'Lean preset.' },
      { value: 'ghost', label: 'ghost', description: 'core only' },
    ]);
  });

  it('marks only the current mode and lists its layers', () => {
    expect(presetOptionLabel('copilot', ['team', 'plan'], 'copilot')).toBe('[x] copilot: team, plan');
    expect(presetOptionLabel('minimal', ['team'], 'copilot')).toBe('[ ] minimal: team');
    expect(presetOptionLabel('bare', [], 'copilot')).toBe('[ ] bare: core only');
  });

  it('recovers the bare mode name from a rendered option', () => {
    expect(optionName('[x] copilot: team, plan')).toBe('copilot');
    expect(optionName('copilot')).toBe('copilot');
  });
});

describe('switch summaries', () => {
  it('tells a launcher session it must relaunch, and a synced one that it reloaded', () => {
    expect(applySummary('copilot', ['team'], true, false, 'process-relaunch')).toContain('is pending');
    expect(applySummary('copilot', ['team'], true, false, 'process-relaunch')).toContain('remains active');
    expect(applySummary('copilot', ['team'], true, false, 'process-relaunch', true)).toContain(
      'the supervisor is restarting the agent',
    );
    expect(applySummary('copilot', ['team'], false, true, 'pi-reload')).toContain('Pi reloaded.');
    expect(applySummary('copilot', ['team'], false, false)).toContain('Hooks reloaded.');
    // Stale on a launcher session: hooks change in place, extensions cannot.
    expect(applySummary('copilot', ['team'], true, false)).toContain('Extensions are fixed at launch');
  });

  it('distinguishes an already-active mode from one that needs a relaunch', () => {
    expect(presetSummary('copilot', ['team'], 'copilot')).toContain('Already using this preset.');
    expect(presetSummary('bare', [], 'bare')).toContain('Preset bare: core only');
    expect(presetSummary('minimal', ['team'], 'copilot', false)).toContain('Relaunch with:');
    expect(presetSummary('minimal', ['team'], 'copilot', true)).not.toContain('Relaunch with:');
  });
});

describe('error rendering', () => {
  it('renders any thrown value as a message', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });
});
