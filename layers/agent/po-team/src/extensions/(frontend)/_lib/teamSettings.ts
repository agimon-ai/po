import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

import { TEAM_CONFIG_SECTION_ID, TEAM_SETTING_SHAPES } from '../../../types/teamSettings';

/** The shared host owns scope selection, rendering, and config writes. */
export function createTeamSettingsSection(t: (key: string, fallback: string) => string): SettingsSectionContribution {
  const copy: Record<string, () => { label: string; detail: string; placeholder?: string }> = {
    model: () => ({
      label: t('team.settings.model', 'Default model'),
      detail: t('team.settings.modelDetail', 'Model used when the agent frontmatter does not set one.'),
    }),
    excludeTools: () => ({
      label: t('team.settings.excludeTools', 'Excluded tools'),
      detail: t(
        'team.settings.excludeToolsDetail',
        'Comma-separated tool names added to the layer exclusions. Existing restrictions still apply.',
      ),
    }),
  };
  const translateCopy: NonNullable<SettingsSectionContribution['translateCopy']> = (t) => ({
    label: t('team.settings.title', 'Team'),
    detail: t(
      'team.settings.detail',
      'Subagent defaults for new sessions, used only where agent frontmatter is unset. Existing overrides still apply.',
    ),
  });
  return {
    id: TEAM_CONFIG_SECTION_ID,
    ...translateCopy(t),
    translateCopy,
    order: 50,
    // The thinking key rides on the default model's Model choice control rather than a select of its own.
    // Fallback models are not offered here: a tier already falls through its own chain.
    fields: TEAM_SETTING_SHAPES.filter((shape) => shape.id !== 'thinking' && shape.id !== 'fallbackModels').map(
      (shape) =>
        shape.models === true
          ? {
              id: shape.id,
              get label() {
                return copy[shape.id]?.().label ?? shape.label;
              },
              kind: 'model' as const,
              keyPath: shape.keyPath,
              thinkingKeyPath: [...shape.keyPath.slice(0, -1), 'thinking'],
              defaultTier: 'standard' as const,
              get detail() {
                return copy[shape.id]?.().detail ?? shape.detail;
              },
            }
          : {
              id: shape.id,
              get label() {
                return copy[shape.id]?.().label ?? shape.label;
              },
              kind: 'text' as const,
              keyPath: shape.keyPath,
              get detail() {
                return copy[shape.id]?.().detail ?? shape.detail;
              },
              get placeholder() {
                return copy[shape.id]?.().placeholder ?? shape.placeholder;
              },
            },
    ),
  };
}

export const teamSettingsSection = createTeamSettingsSection((_key, fallback) => fallback);
