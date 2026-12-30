import { ToolMetrics } from './ToolMetrics';

const meta = { title: 'Log/ToolMetrics', component: ToolMetrics, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => (
    <div className="w-screen max-w-5xl bg-po-bg p-6">
      <ToolMetrics
        tools={[
          { name: 'bash', calls: 42, p90TotalTokens: 146000 },
          { name: 'read', calls: 91, p90TotalTokens: 83000 },
          { name: 'mcp_workspace_repository_search_with_a_long_name', calls: 7, p90TotalTokens: 24000 },
        ]}
      />
    </div>
  ),
};
// This is the real shape in the observed global sink: no attributed tool rows.
export const NotRecorded = {
  render: () => (
    <div className="w-screen max-w-5xl bg-po-bg p-6">
      <ToolMetrics tools={[]} />
    </div>
  ),
};

export const MoreRecorded = {
  render: () => (
    <div className="flex w-screen max-w-5xl flex-col gap-2 bg-po-bg p-6">
      <ToolMetrics
        tools={[
          { name: 'bash', calls: 42, p90TotalTokens: 146000 },
          { name: 'read', calls: 91, p90TotalTokens: 83000 },
        ]}
      />
      <p className="text-xs text-po-dim">Showing 2 returned tools with token samples (more recorded)</p>
    </div>
  ),
};

export const AllRecorded = {
  render: () => (
    <div className="flex w-screen max-w-5xl flex-col gap-2 bg-po-bg p-6">
      <ToolMetrics tools={[{ name: 'bash', calls: 42, p90TotalTokens: 146000 }]} />
      <p className="text-xs text-po-dim">Showing all 1 tools with token samples in this selection</p>
    </div>
  ),
};
