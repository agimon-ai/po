import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { WrenchIcon } from '@agimon-ai/po-web-components';

import { McpHostSettingsPanel } from './_components/McpHostSettingsPanel';
import { pluginLogo } from './_components/pluginLogo';
export default defineSettingsPanel({
  label: 'MCP servers',
  logo: pluginLogo,
  detail: 'Your own MCP servers, available in every repository. A repository server with the same name wins.',
  icon: WrenchIcon,
  component: McpHostSettingsPanel,
});
