import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';

import { WorkspaceStableMcpPanel } from './_components/WorkspaceStableMcpPanel';

export default defineRepositorySettingsPanel({
  label: 'Stable Session MCP addresses',
  detail: 'Workspace-owned Session MCP addresses that keep one URL when moved between sessions.',
  order: 110,
  component: WorkspaceStableMcpPanel,
});
