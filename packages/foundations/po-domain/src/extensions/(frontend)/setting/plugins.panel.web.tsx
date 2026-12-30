import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { PuzzleIcon } from '@agimon-ai/po-web-components';

import { PluginSettingsPage } from './_components/PluginSettingsPage';

export default defineSettingsPanel({
  label: 'Codex and Claude plugins',
  detail:
    'Codex and Claude Code plugins: their skills and MCP servers. Put one in a domain to load it where that domain is picked, or switch it on standalone to load it everywhere.',
  icon: PuzzleIcon,
  order: 0,
  menuGroup: 'extensions',
  component: PluginSettingsPage,
});
