import { t } from '@agimon-ai/po-core/web';
import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { AppWindowIcon } from '@agimon-ai/po-web-components';

import { browseSettingsSection } from '../_lib/browseSettings';
import { BrowserSettingsPanel } from './_components/BrowserSettingsPanel';

/** One page for the browser Po uses: local engine and profiles, or a remote host's daily use. */
export default defineSettingsPanel({
  label: t('browse.ui.browser', 'Browser'),
  detail: t(
    'browse.ui.theBrowserPoUsesForWebTasksAndHowLongYourSignInsLast',
    'The browser Po uses for web tasks, and how long your sign-ins last.',
  ),
  order: browseSettingsSection(t).order,
  icon: AppWindowIcon,
  component: BrowserSettingsPanel,
});
