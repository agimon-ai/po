import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import showSession from '../src/extensions/workspaces/sessions/(backend)/tool/show_session.mcp';
import { sessionViewSchema } from '../src/schemas/mcpSessionView';
import { createShowSessionTool } from '../src/services/mcpContextTools';

describe('session MCP App', () => {
  it.each(['/private/workspace/po', 'C:\\private\\workspace\\po'])(
    'projects a fresh summary without instructions or private paths: %s',
    async (root) => {
      let revision = 1;
      const context = {
        loadContext: () => ({
          session: { id: 'child-session', revision },
          repository: { root, cwd: '/private/worktree' },
          selection: {
            profile: 'ponytail',
            domains: ['development'],
            preset: 'copilot',
            activeLayers: ['team'],
            modes: ['plan'],
          },
          instructions: [{ path: 'AGENTS.md', content: 'private instructions' }],
          persona: 'private persona',
        }),
      } as unknown as PoMcpPluginContext;
      const tool = createShowSessionTool(context);
      expect(tool._meta).toMatchObject({
        ui: { visibility: ['model', 'app'] },
      });
      expect(tool.outputSchema).toEqual(sessionViewSchema);
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      const response = await tool.execute('call', {}, undefined, undefined, {} as never);
      expect(response.structuredContent).toEqual({
        sessionId: 'child-session',
        revision: 1,
        repositoryName: 'po',
        profile: 'ponytail',
        preset: 'copilot',
        domains: ['development'],
        layers: ['team'],
        modes: ['plan'],
      });
      expect(Value.Check(sessionViewSchema, response.structuredContent)).toBe(true);
      expect(JSON.stringify(response)).not.toContain('private');
      expect(response.content).toEqual([{ type: 'text', text: expect.stringContaining('Repository: po') }]);
      expect(response._meta).toEqual({ widgetType: 'session' });
      revision = 2;
      expect((await tool.execute('refresh', {}, undefined, undefined, {} as never)).structuredContent?.revision).toBe(
        2,
      );
      expect(typeof showSession === 'function' ? showSession(context)._meta : showSession._meta).toEqual(tool._meta);
    },
  );

  it('supports empty/default selections without inventing a profile or mode', async () => {
    const context = {
      loadContext: () => ({
        session: { id: 'session', revision: 0 },
        repository: { root: '/', cwd: '/' },
        selection: { profile: null, domains: [], preset: 'copilot', activeLayers: [] },
      }),
    } as unknown as PoMcpPluginContext;
    const result = await createShowSessionTool(context).execute('call', {}, undefined, undefined, {} as never);
    expect(result.structuredContent).toMatchObject({
      repositoryName: 'Repository',
      profile: null,
      domains: [],
      layers: [],
      modes: [],
    });
    expect(JSON.stringify(result.content)).toContain('Profile: Default');
    expect(JSON.stringify(result.content)).toContain('Modes: None');
  });
});
