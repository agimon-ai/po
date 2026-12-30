import { t } from '@agimon-ai/po-core/web';
import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

/**
 * What Po Desktop passes from your login shell to the server and agents. Settings
 * fields write single values, so the lists are shown here and edited in the file.
 */
export const desktopEnvironmentSettingsSection: SettingsSectionContribution = {
  id: 'desktop-environment',
  desktopOnly: true,
  get label() {
    return t('computerUse.ui.desktopEnvironment', 'desktop environment');
  },
  get detail() {
    return t(
      'computerUse.ui.chooseWhichLoginShellVariablesPoDesktop',
      'choose which login-shell variables Po Desktop passes to agents',
    );
  },
  order: 46,
  groups: [
    {
      id: 'shell',
      get label() {
        return t('computerUse.ui.loginShell', 'login shell');
      },
      get detail() {
        return t(
          'computerUse.ui.poDesktopReadsYourLoginShellOnce',
          'Po Desktop reads your login shell once at start. Changes apply the next time Po Desktop starts. Core variables and PO_ settings always pass.',
        );
      },
    },
  ],
  fields: [
    {
      id: 'inherit',
      get label() {
        return t('computerUse.ui.variablesToPass', 'variables to pass');
      },
      kind: 'select',
      keyPath: ['desktopEnvironment', 'inherit'],
      group: 'shell',
      presentation: 'cards',
      defaultValue: 'all',
      options: [
        {
          value: 'all',
          get label() {
            return t('computerUse.ui.everything', 'everything');
          },
          get detail() {
            return t(
              'computerUse.ui.everyExportedVariableIncludingAPIKeysMinus',
              'Every exported variable, including API keys, minus exclusions.',
            );
          },
        },
        {
          value: 'core',
          get label() {
            return t('computerUse.ui.coreOnly', 'core only');
          },
          get detail() {
            return t(
              'computerUse.ui.hOMEPATHUSERAndSimilarAddOthers',
              'HOME, PATH, USER and similar. Add others under desktopEnvironment.set in ~/.po/config.yaml.',
            );
          },
        },
      ],
    },
    {
      id: 'exclude',
      get label() {
        return t('computerUse.ui.excluded', 'excluded');
      },
      kind: 'info',
      keyPath: ['desktopEnvironment', 'exclude'],
      group: 'shell',
      get detail() {
        return t(
          'computerUse.ui.namePatternsKeptOutSuchAsTOKEN',
          'Name patterns kept out, such as *_TOKEN. Edit desktopEnvironment.exclude in ~/.po/config.yaml.',
        );
      },
    },
    {
      id: 'include-only',
      get label() {
        return t('computerUse.ui.onlyThese', 'only these');
      },
      kind: 'info',
      keyPath: ['desktopEnvironment', 'includeOnly'],
      group: 'shell',
      get detail() {
        return t(
          'computerUse.ui.whenSetOnlyMatchingNamesPassEdit',
          'When set, only matching names pass. Edit desktopEnvironment.includeOnly in ~/.po/config.yaml.',
        );
      },
    },
  ],
};
