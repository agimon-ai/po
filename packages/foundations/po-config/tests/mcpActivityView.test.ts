vi.mock('@agimon-ai/po-core/web', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/web')>()),
  useT: () => t,
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (value: unknown) => [value, () => undefined],
  useEffect: () => undefined,
  useRef: (value: unknown) => ({ current: value }),
}));
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { vi } from 'vitest';
import { describe, expect, it } from 'vitest';

import { mcp } from '../generated/mcp';

describe('Config MCP widget contributions', () => {
  it('binds each tool to its own package-owned component and leaves UI resource composition to sync', async () => {
    const scope = typeof mcp.session === 'function' ? await mcp.session({} as PoMcpPluginContext) : mcp.session;
    expect(scope.tools?.map((tool) => [tool.name, tool._meta?.['po/widget']])).toEqual([
      ['load_context', '@agimon-ai/po-config/load_context'],
      ['rename_thread', '@agimon-ai/po-config/rename_thread'],
      ['show_session', '@agimon-ai/po-config/show_session'],
    ]);
    expect(scope.uiResources ?? []).toEqual([]);
    expect(scope.tools?.find((tool) => tool.name === 'show_session')?._meta?.ui?.visibility).toEqual(['model', 'app']);
    expect(scope.tools?.find((tool) => tool.name === 'load_context')?._meta?.ui).toBeUndefined();
    expect(scope.tools?.find((tool) => tool.name === 'rename_thread')?._meta?.ui).toBeUndefined();
  });
});

it('renders each widget in both languages without translating arguments', async () => {
  const loadContextWidget = (
    await import(['../src/extensions/workspaces/sessions/(frontend)/tool/', 'load_context.mcp.tsx'].join(''))
  ).default;
  const renameWidget = (
    await import(['../src/extensions/workspaces/sessions/(frontend)/tool/', 'rename_thread.mcp.tsx'].join(''))
  ).default;
  const sessionWidget = (
    await import(['../src/extensions/workspaces/sessions/(frontend)/tool/', 'show_session.mcp.tsx'].join(''))
  ).default;
  resetLocaleForTests();
  const release = registerLocaleCatalog('zh-CN', {
    'config.mcp.loadContext': '加载仓库上下文',
    'config.mcp.renameThread': '重命名对话',
    'config.mcp.title': '标题',
    'config.mcp.sessionTitle': 'Po 会话',
    'config.mcp.refresh': '刷新',
  });
  try {
    for (const locale of ['en', 'zh-CN', 'en']) {
      setLocale(locale);
      const props = { args: { title: 'user-title' }, result: null, phase: 'running' as const };
      expect(JSON.stringify(loadContextWidget(props))).toContain(
        locale === 'zh-CN' ? '加载仓库上下文' : 'Load repository context',
      );
      const renamed = JSON.stringify(renameWidget(props));
      expect(renamed).toContain(locale === 'zh-CN' ? '重命名对话' : 'Rename thread');
      expect(renamed).toContain('user-title');
      expect(JSON.stringify(sessionWidget(props))).toContain(locale === 'zh-CN' ? '刷新' : 'Refresh');
    }
  } finally {
    release();
    resetLocaleForTests();
  }
});
