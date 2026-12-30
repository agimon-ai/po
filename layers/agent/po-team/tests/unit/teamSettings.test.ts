import { readFileSync } from 'node:fs';

import { PO_PLANNING_THINKING_LEVELS } from '@agimon-ai/po-config';
import { formatMessage, translateMessage } from '@agimon-ai/po-core/locale';
import { UsersIcon } from '@agimon-ai/po-web-components';
import { describe, expect, it } from 'vitest';

import { createTeamSettingsSection, teamSettingsSection } from '../../src/extensions/(frontend)/_lib/teamSettings';
import globalSettings from '../../src/extensions/(frontend)/setting/team.web';
import workspaceSettings from '../../src/extensions/workspaces/(frontend)/setting/team.web';
import { TEAM_SETTING_SHAPES, TEAM_THINKING_LEVELS } from '../../src/types/teamSettings';

const liveFields = ['model', 'thinking', 'fallbackModels', 'excludeTools'];

describe('Team settings contributions', () => {
  it('contributes the same shared Team section at global and workspace scope', () => {
    const section = { ...teamSettingsSection, icon: UsersIcon };
    const { translateCopy: _globalCopy, ...globalValue } = globalSettings;
    const { translateCopy: _workspaceCopy, ...workspaceValue } = workspaceSettings;
    const { translateCopy: _copy, ...value } = section;
    expect(globalValue).toEqual(value);
    expect(workspaceValue).toEqual(value);
    expect(section).toMatchObject({ id: 'team', label: 'Team' });
    expect(section.detail).toContain('new sessions');
    expect(section.detail).toContain('frontmatter is unset');
    expect(section.detail).toContain('Existing overrides still apply');
    expect(teamSettingsSection).not.toHaveProperty('icon');
  });

  it('writes only the four supported root subagents defaults, with no per-agent overrides or extensions', () => {
    expect(TEAM_SETTING_SHAPES.map((shape) => shape.id)).toEqual(liveFields);
    // Thinking rides on the default model's Model choice control, and fallback models are not offered.
    const drawn = liveFields.filter((id) => id !== 'thinking' && id !== 'fallbackModels');
    expect(teamSettingsSection.fields.map((field) => field.keyPath)).toEqual(drawn.map((id) => ['subagents', id]));
    expect(teamSettingsSection.fields.map((field) => field.id)).toEqual(drawn);
    expect(teamSettingsSection.fields[0]?.thinkingKeyPath).toEqual(['subagents', 'thinking']);
  });

  it('uses the shared Model choice on the Standard tier and comma-text list fields', () => {
    const byId = new Map(teamSettingsSection.fields.map((field) => [field.id, field]));
    expect(byId.get('model')).toMatchObject({
      kind: 'model',
      keyPath: ['subagents', 'model'],
      thinkingKeyPath: ['subagents', 'thinking'],
      defaultTier: 'standard',
    });
    expect(TEAM_THINKING_LEVELS).toEqual(PO_PLANNING_THINKING_LEVELS);
    expect(byId.has('thinking')).toBe(false);
    expect(byId.has('fallbackModels')).toBe(false);
    expect(byId.get('excludeTools')).toMatchObject({ kind: 'text' });
    expect(byId.get('excludeTools')?.detail).toContain('Comma-separated');
  });

  it('advertises global and workspace web scopes without adding dependencies', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(manifest.poWeb.scopes).toEqual(['host', 'workspace', 'session']);
    expect(manifest.dependencies['@agimon-ai/po-web-components']).toBe('workspace:*');
  });
});

it('reads field and option translations lazily without changing stored values', () => {
  let locale = 'en';
  const t = (key: string, fallback: string) =>
    translateMessage(
      {
        'zh-CN': {
          'team.settings.model': '默认模型',
          'team.settings.excludeTools': '排除的工具',
        },
      },
      locale,
      key,
      fallback,
    );
  const section = createTeamSettingsSection(t);
  const model = section.fields[0]!;
  const excluded = section.fields[1]!;
  expect(model.label).toBe('Default model');
  locale = 'zh-CN';
  expect(model.label).toBe('默认模型');
  expect(excluded.label).toBe('排除的工具');
  expect(model.keyPath).toEqual(['subagents', 'model']);
  expect(excluded.placeholder).toBe('tool-one, tool-two');
  locale = 'en';
  expect(model.label).toBe('Default model');
  expect(excluded.label).toBe('Excluded tools');
  expect(t('unknown', 'Whole English fallback')).toBe(formatMessage('Whole English fallback'));
});
