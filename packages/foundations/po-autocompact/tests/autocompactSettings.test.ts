import { PO_PLANNING_THINKING_LEVELS, parseAutocompactModeConfig } from '@agimon-ai/po-config';
import { ShrinkIcon } from '@agimon-ai/po-web-components';
import { describe, expect, it } from 'vitest';

import { createAutocompactSettingsSection } from '../src/extensions/(frontend)/_lib/autocompactSettings';
import globalSettings from '../src/extensions/(frontend)/setting/autocompact.web';
import workspaceSettings from '../src/extensions/workspaces/(frontend)/setting/autocompact.web';
import {
  AUTOCOMPACT_CONFIG_SECTION_ID,
  AUTOCOMPACT_SETTING_SHAPES,
  AUTOCOMPACT_THINKING_LEVELS,
} from '../src/types/autocompactSettings';
const webPlugin = {
  id: 'autocompact',
  settingsSections: [globalSettings, workspaceSettings],
};

/** The value a settings field of this shape would send, in the string form the page writes. */
function sampleValue(id: string): string {
  if (id === 'enabled') return 'false';
  if (id === 'model') return 'openai/gpt-5';
  if (id === 'thinking') return 'low';
  if (id === 'assistantIdleMinutes') return '7';
  return '0.6';
}

describe('autocompact settings', () => {
  it('offers exactly the thinking levels the config parser accepts', () => {
    expect(AUTOCOMPACT_THINKING_LEVELS).toEqual([...PO_PLANNING_THINKING_LEVELS]);
  });

  it('writes key paths the config parser accepts, in the page string form', () => {
    const document: Record<string, unknown> = {};
    for (const shape of AUTOCOMPACT_SETTING_SHAPES) {
      expect(shape.keyPath.slice(0, 2)).toEqual(['modes', AUTOCOMPACT_CONFIG_SECTION_ID]);
      const leaf = shape.keyPath.slice(2);
      let cursor = document;
      for (const segment of leaf.slice(0, -1)) {
        cursor[segment] ??= {};
        cursor = cursor[segment] as Record<string, unknown>;
      }
      cursor[leaf.at(-1)!] = sampleValue(shape.id);
    }

    expect(parseAutocompactModeConfig(document, '/config.yaml')).toEqual({
      enabled: false,
      model: 'openai/gpt-5',
      thinking: 'low',
      assistantIdleMinutes: 7,
      thresholds: { pass1: 0.6, pass2: 0.6, pass3: 0.6 },
    });
  });

  it.each(['0', '1.5', '10081', 'soon'])('rejects invalid assistant delay %s', (assistantIdleMinutes) => {
    expect(() => parseAutocompactModeConfig({ assistantIdleMinutes }, '/config.yaml')).toThrow('assistantIdleMinutes');
  });

  it('contributes one settings page and nothing else to the cockpit', () => {
    expect(webPlugin.id).toBe('autocompact');
    const { translateCopy: _translateCopy, ...withIcon } = createAutocompactSettingsSection(
      (_key, fallback) => fallback,
      ShrinkIcon,
    );
    expect(webPlugin.settingsSections).toMatchObject([withIcon, withIcon]);

    const byId = new Map(withIcon.fields.map((field) => [field.id, field]));
    expect(byId.get('model')).toMatchObject({
      kind: 'model',
      keyPath: ['modes', 'autocompact', 'model'],
      thinkingKeyPath: ['modes', 'autocompact', 'thinking'],
      defaultTier: 'fast',
    });
    // Thinking rides on the Model choice control rather than a field of its own.
    expect(byId.has('thinking')).toBe(false);
    expect(byId.get('assistantIdleMinutes')).toMatchObject({
      kind: 'text',
      placeholder: '3',
      keyPath: ['modes', 'autocompact', 'assistantIdleMinutes'],
    });
    expect(byId.get('thresholds.pass1')).toMatchObject({ kind: 'text' });
  });

  it('resolves field and option copy after installation without changing what the form writes', () => {
    let chinese = false;
    const section = createAutocompactSettingsSection((key, fallback) =>
      chinese
        ? (({ 'autocompact.settings.enabled': '启用', 'autocompact.settings.true': '是' } as Record<string, string>)[
            key
          ] ?? fallback)
        : fallback,
    );
    const field = section.fields.find(({ id }) => id === 'enabled')!;
    expect(field.label).toBe('enabled');
    chinese = true;
    expect(field).toMatchObject({ label: '启用', keyPath: ['modes', 'autocompact', 'enabled'] });
    expect(field.options?.[0]).toEqual({ value: 'true', label: '是' });
  });
});
