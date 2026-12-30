// @vitest-environment jsdom
import type { BrainServicesSnapshot } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { BrainView } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView';
import { withOutboundMcpGraph, withSessionMcpGraph, type BrainSessionGraph } from '../../src/types/brainGraph';

const emptyServices: BrainServicesSnapshot = {
  scope: { id: 's1', level: 'session' },
  scopes: [],
  packages: [],
  services: [],
  consumers: [],
  edges: [],
  diagnostics: [],
};

describe('BrainView MCP UI (H3 + S6)', () => {
  it('renders Host Brain scope banner on host scope', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(BrainView, { services: emptyServices, scope: 'host', state: 'populated' }));
      });
      expect(host.textContent).toContain('Host Brain shows installed structure.');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('loads canonical node-detail on MCP selection, collapses disconnected server children, and runs direction-specific nodeActions', async () => {
    const graph = withSessionMcpGraph(
      withOutboundMcpGraph(
        { nodes: [], links: [] },
        {
          revision: 5,
          ready: true,
          servers: [
            {
              name: 'github',
              source: 'workspace',
              state: 'connected',
              tools: [{ name: 'search', piName: 'github_search', inContext: true }],
            },
            {
              name: 'offline',
              source: 'personal',
              state: 'failed',
              diagnosticCode: 'CONNECTION_REFUSED',
              tools: [{ name: 'hidden_tool', piName: 'offline_hidden_tool', inContext: false }],
            },
          ],
        },
        [],
      ),
      {
        revision: 9,
        capabilities: [
          {
            kind: 'skill',
            source: '@agimon-ai/po-plan',
            name: 'plan-guide',
            description: 'Plan guide',
            active: true,
            guides: ['write_plan'],
          },
          {
            kind: 'tool',
            source: '@agimon-ai/po-plan',
            name: 'write_plan',
            description: 'Write plan',
            active: true,
          },
        ],
        unavailable: [{ kind: 'tool', source: '@agimon-ai/po-local', name: 'local_only', reason: 'Host only' }],
      },
      [],
    );

    const skills: BrainSessionGraph = {
      revision: 9,
      ready: true,
      graph,
      diagnostics: [],
      mcpDiagnostics: ['REBUILDING'],
      mcpUnavailable: [{ kind: 'tool', source: '@agimon-ai/po-local', name: 'local_only', reason: 'Host only' }],
    };

    const onReadMcpNodeDetail = vi.fn(async ({ nodeId }: { nodeId: string; revision: number }) => {
      if (nodeId.startsWith('outbound-mcp-tool:')) {
        return {
          kind: 'outbound-mcp-tool' as const,
          nodeId,
          revision: 5,
          serverName: 'github',
          toolName: 'search',
          piName: 'github_search',
          source: 'workspace' as const,
          serverState: 'connected' as const,
          inContext: true,
          parameters: [{ name: 'q', type: 'string' as const, required: true }],
          omittedParameterCount: 1,
          parametersTruncated: false,
        };
      }
      return {
        kind: 'inbound-mcp-skill' as const,
        nodeId,
        revision: 9,
        source: '@agimon-ai/po-plan',
        skillName: 'plan-guide',
        active: true,
        availability: 'available' as const,
        grantScopeNote: 'connection-dependent' as const,
        guidedToolIds: ['mcp-tool:@agimon-ai/po-plan/write_plan'],
        hasBody: true,
      };
    });

    const actionRun = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(BrainView, {
            services: emptyServices,
            scope: 'session',
            state: 'populated',
            skills,
            initialGraph: 'skills',
            graphRequest: { graph: 'skills', selection: 'outbound-mcp-tool:github/search' },
            onReadMcpNodeDetail,
            nodeActions: [
              {
                id: 'manage-outbound',
                label: 'Manage Outbound MCP',
                matches: (node) => node.mcpDirection === 'outbound',
                run: actionRun,
              },
            ],
          }),
        );
      });

      expect(onReadMcpNodeDetail).toHaveBeenCalledWith(
        { nodeId: 'outbound-mcp-tool:github/search', revision: 5 },
        expect.any(AbortSignal),
      );
      expect(host.textContent).toContain('github_search');
      expect(host.textContent).toContain('Outbound MCP catalog is rebuilding');
      expect(host.textContent).toContain('1 local capabilities have no Session MCP equivalent.');
      expect(host.textContent).not.toContain('hidden_tool');

      const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Manage Outbound MCP');
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      expect(actionRun).toHaveBeenCalledTimes(1);

      // Missing deep-link selection shows calm notice
      await act(async () => {
        root.render(
          createElement(BrainView, {
            services: emptyServices,
            scope: 'session',
            state: 'populated',
            skills,
            initialGraph: 'skills',
            graphRequest: { graph: 'skills', selection: 'mcp-server:gone' },
            onReadMcpNodeDetail,
          }),
        );
      });
      expect(host.textContent).toContain('The requested node is no longer present in this session.');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
