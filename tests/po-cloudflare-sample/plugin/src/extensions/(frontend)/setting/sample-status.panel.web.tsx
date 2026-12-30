import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { WrenchIcon } from '@agimon-ai/po-web-components';

export default defineSettingsPanel({
  label: 'Sample status',
  detail: 'Check the sample Worker.',
  icon: WrenchIcon,
  component: () => <a href="/api/plugins/sample-status">View sample Worker status</a>,
});
