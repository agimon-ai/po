import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';

import { McpRepositorySettingsPanel } from './_components/McpRepositorySettingsPanel';
export default defineRepositorySettingsPanel({
  label: 'MCP servers',
  detail: "The MCP servers this repository's sessions can use, what each one offers, and where to sign in.",
  order: 100,
  component: McpRepositorySettingsPanel,
});
