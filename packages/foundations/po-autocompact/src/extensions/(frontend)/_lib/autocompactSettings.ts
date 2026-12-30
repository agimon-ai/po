import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

import { AUTOCOMPACT_CONFIG_SECTION_ID, AUTOCOMPACT_SETTING_SHAPES } from '../../../types/autocompactSettings';

/** The thinking key the summarization Model choice saves beside its model key. */
const THINKING_KEY_PATH: readonly string[] = AUTOCOMPACT_SETTING_SHAPES.find((shape) => shape.id === 'thinking')
  ?.keyPath ?? ['modes', AUTOCOMPACT_CONFIG_SECTION_ID, 'thinking'];

/**
 * The autocompact settings, as the cockpit's settings page renders them.
 *
 * Built from the same descriptor table the runtime resolves against, so the
 * page and the extension cannot disagree about which config key a field writes.
 * The host owns the scope switch and the writes; this only says what the fields
 * are.
 */
export function createAutocompactSettingsSection(
  t: (key: string, fallback: string) => string,
  icon?: SettingsSectionContribution['icon'],
): SettingsSectionContribution {
  const translateCopy: NonNullable<SettingsSectionContribution['translateCopy']> = (t) => ({
    label: t('autocompact.settings.title', 'autocompact'),
    detail: t(
      'autocompact.settings.detail',
      'the model that writes checkpoint summaries, and when each compaction pass fires',
    ),
  });
  const copy: Record<string, () => { label: string; detail: string; placeholder?: string }> = {
    enabled: () => ({
      label: t('autocompact.settings.enabled', 'enabled'),
      detail: t('autocompact.settings.enabledDetail', 'off leaves compaction to Pi. unset is on.'),
      placeholder: t('autocompact.settings.on', 'on'),
    }),
    model: () => ({
      label: t('autocompact.settings.model', 'summarization model'),
      detail: t('autocompact.settings.modelDetail', 'model that writes the checkpoint summaries.'),
    }),
    assistantIdleMinutes: () => ({
      label: t('autocompact.settings.assistantIdleMinutes', 'assistant idle delay (minutes)'),
      detail: t(
        'autocompact.settings.assistantIdleMinutesDetail',
        'how long an assistant stays idle before it can compact without waking. whole minutes from 1 to 10080.',
      ),
    }),
    'thresholds.pass1': () => ({
      label: t('autocompact.settings.pass1', 'pass 1 threshold'),
      detail: t(
        'autocompact.settings.pass1Detail',
        'fraction of the remaining context window at which the first pass fires.',
      ),
    }),
    'thresholds.pass2': () => ({
      label: t('autocompact.settings.pass2', 'pass 2 threshold'),
      detail: t('autocompact.settings.pass2Detail', 'second pass. a value below pass 1 is raised back to it.'),
    }),
    'thresholds.pass3': () => ({
      label: t('autocompact.settings.pass3', 'pass 3 threshold'),
      detail: t(
        'autocompact.settings.pass3Detail',
        'last pass before Pi compacts natively. a value below pass 2 is raised back to it.',
      ),
    }),
  };
  const optionCopy: Record<string, () => string> = {
    true: () => t('autocompact.settings.true', 'true'),
    false: () => t('autocompact.settings.false', 'false'),
  };
  return {
    id: AUTOCOMPACT_CONFIG_SECTION_ID,
    icon,
    ...translateCopy(t),
    translateCopy,
    order: 40,
    // The thinking key rides on the model field's Model choice control rather than a select of its own.
    fields: AUTOCOMPACT_SETTING_SHAPES.filter((shape) => shape.id !== 'thinking').map((shape) =>
      shape.models === true
        ? {
            id: shape.id,
            get label() {
              return copy[shape.id]?.().label ?? shape.label;
            },
            kind: 'model' as const,
            keyPath: shape.keyPath,
            thinkingKeyPath: THINKING_KEY_PATH,
            defaultTier: 'fast' as const,
            get detail() {
              return copy[shape.id]?.().detail ?? shape.detail;
            },
          }
        : {
            id: shape.id,
            get label() {
              return copy[shape.id]?.().label ?? shape.label;
            },
            kind: shape.options !== undefined ? ('select' as const) : ('text' as const),
            keyPath: shape.keyPath,
            get detail() {
              return copy[shape.id]?.().detail ?? shape.detail;
            },
            get placeholder() {
              return copy[shape.id]?.().placeholder ?? shape.placeholder;
            },
            ...(shape.options === undefined
              ? {}
              : {
                  options: shape.options.map((option) => ({
                    value: option,
                    get label() {
                      return optionCopy[option]?.() ?? option;
                    },
                  })),
                }),
          },
    ),
  };
}
