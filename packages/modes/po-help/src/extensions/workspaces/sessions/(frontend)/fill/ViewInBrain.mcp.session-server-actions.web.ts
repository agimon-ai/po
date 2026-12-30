import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { openBrainTab } from '../../../../(frontend)/fill/_components/BrainPage';

export default defineFill({
  data: {
    id: 'view-in-brain',
    label: 'View in Brain',
    run(serverName: string, props: WebPluginSlotProps) {
      openBrainTab(props, { graph: 'skills', selection: `mcp-server:${serverName}` });
    },
  },
});
