import { t } from '@agimon-ai/po-core/web';
import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

export const computerUseSettingsSection: SettingsSectionContribution = {
  id: 'computer-use',
  desktopOnly: true,
  get label() {
    return t('computerUse.ui.computerUse', 'computer use');
  },
  get detail() {
    return t(
      'computerUse.ui.letPoSeeAndControlAnAppWindow',
      'let Po see and control an app window or your desktop when you approve it',
    );
  },
  order: 45,
  fields: [
    {
      id: 'enabled',
      get label() {
        return t('computerUse.ui.enableComputerUse', 'enable computer use');
      },
      kind: 'toggle',
      keyPath: ['computerUse', 'enabled'],
      get detail() {
        return t(
          'computerUse.ui.makesTheComputerUseModeAvailableInSessions',
          'Makes the Computer Use mode available in sessions. It also needs Accessibility and Screen and system audio recording in Settings > permissions. Po asks you before every run.',
        );
      },
    },
  ],
};
