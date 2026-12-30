import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

import { PLAN_CONFIG_SECTION_ID, PLAN_SETTING_SHAPES } from '../../../types/planSettings';

const THINKING_SUFFIX = '.thinking';

/**
 * The planning settings, as the cockpit's settings page renders them.
 *
 * Built from the same descriptor table the terminal panel uses, so the two
 * surfaces cannot disagree about which config key a field writes. The host owns
 * the scope switch and the writes; this only says what the fields are.
 */
export function createPlanSettingsSection(
  t: Translate,
  icon?: SettingsSectionContribution['icon'],
): SettingsSectionContribution {
  const copy: Record<string, { label: string; detail: string; placeholder?: string; inheritLabel?: string }> = {
    'main.model': {
      get label() {
        return t('plan.ui.mainModel', 'main model');
      },
      get detail() {
        return t(
          'plan.ui.modelTheMainAgentSwitchesToWhilePlanModeIsOn',
          'model the main agent switches to while plan mode is on.',
        );
      },
      get inheritLabel() {
        return t('plan.ui.sessionModel', 'Session model');
      },
    },
    'subagents.model': {
      get label() {
        return t('plan.ui.subagentModel', 'subagent model');
      },
      get detail() {
        return t(
          'plan.ui.modelForDelegatedPlanningSubagents',
          'model for delegated planning subagents. unset uses the Team choice for each agent.',
        );
      },
      get inheritLabel() {
        return t('plan.ui.teamsChoice', "Team's choice");
      },
    },
    plansdirectory: {
      get label() {
        return t('plan.ui.plansDirectory', 'plans directory');
      },
      get detail() {
        return t(
          'plan.ui.absoluteRepoRelativeOrUnderWrittenPlansLandHere',
          'absolute, repo-relative, or under ~. written plans land here.',
        );
      },
      get placeholder() {
        return '~/.po/plans';
      },
    },
  };
  const translateCopy = (t: Translate) => ({
    label: t('plan.ui.planning', 'planning'),
    detail: t(
      'plan.ui.theModelsPlanModeSwitchesToAndWhereWrittenPlansLand',
      'the models plan mode switches to, and where written plans land',
    ),
  });
  return {
    icon,
    id: PLAN_CONFIG_SECTION_ID,
    ...translateCopy(t),
    translateCopy,
    order: 30,
    // Each thinking key rides on its model field's Model choice control rather than a select of its own.
    fields: PLAN_SETTING_SHAPES.filter((shape) => !shape.id.endsWith(THINKING_SUFFIX)).map((shape) =>
      shape.models === true
        ? {
            id: shape.id,
            get label() {
              return copy[shape.id]?.label ?? shape.label;
            },
            kind: 'model' as const,
            keyPath: shape.keyPath,
            thinkingKeyPath: [...shape.keyPath.slice(0, -1), 'thinking'],
            get detail() {
              return copy[shape.id]?.detail ?? shape.detail;
            },
            get inheritLabel() {
              return copy[shape.id]?.inheritLabel;
            },
          }
        : {
            id: shape.id,
            get label() {
              return copy[shape.id]?.label ?? shape.label;
            },
            kind: 'text' as const,
            keyPath: shape.keyPath,
            get detail() {
              return copy[shape.id]?.detail ?? shape.detail;
            },
            get placeholder() {
              return copy[shape.id]?.placeholder ?? shape.placeholder;
            },
          },
    ),
  };
}

export const planSettingsSection = createPlanSettingsSection((_key, fallback) => fallback);

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
