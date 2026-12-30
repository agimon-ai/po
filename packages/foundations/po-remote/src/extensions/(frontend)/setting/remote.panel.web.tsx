import { defineSettingsPanel } from '@agimon-ai/po-core/web';

import { readRemoteSummary } from '../_lib/remoteSummary';
import { RemoteControlSettings } from './_components/RemoteControlSettings';

/** Remote control configures Po itself, so it lists with the host's own pages. */
export default defineSettingsPanel({
  label: 'Remote control',
  detail: 'Reach this Po from your phone or another computer',
  menuGroup: 'general',
  component: RemoteControlSettings,
  summary: readRemoteSummary,
});
