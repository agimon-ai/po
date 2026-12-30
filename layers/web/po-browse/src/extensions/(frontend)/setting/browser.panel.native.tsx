import { t } from '@agimon-ai/po-core/native';
import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { browseSettingsSection } from '../_lib/browseSettings';
import { BrowserSettingsPanel } from './_components/BrowserSettingsPanel.native';

/** Same title and detail as the web panel, so both hosts name the page the same way. */
export default defineSettingsPanel({
  get label() {
    return t('browse.ui.browser', 'Browser');
  },
  get detail() {
    return t(
      'browse.ui.theBrowserPoUsesForWebTasksAndHowLongYourSignInsLast',
      'The browser Po uses for web tasks, and how long your sign-ins last.',
    );
  },
  order: browseSettingsSection(t).order,
  component: BrowserSettingsPanel,
});
