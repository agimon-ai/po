import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

export default defineFill({
  data: {
    id: 'manage-outbound-mcp',
    label: 'Manage Outbound MCP',
    matches(node: { readonly mcpDirection?: string }) {
      return node.mcpDirection === 'outbound';
    },
    run(_node: unknown, props: WebPluginSlotProps) {
      props.openTab('context');
    },
  },
});
