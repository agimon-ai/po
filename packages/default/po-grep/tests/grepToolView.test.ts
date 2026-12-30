import type { PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';

import { grepCallView } from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/grepToolView';

describe('the grep call view', () => {
  it('lists the pattern, search path, glob, case flag, and limit the way the TUI heading does', () => {
    expect(grepCallView({ pattern: 'TODO', path: 'src', glob: '*.ts', ignoreCase: true, limit: 5 })).toEqual({
      pattern: 'TODO',
      details: ['src', '*.ts', 'ignore case', '5 matches'],
    });
    expect(grepCallView({ pattern: 'x' })).toEqual({ pattern: 'x', details: [] });
    expect(grepCallView({ pattern: 'x', path: '.' })).toEqual({ pattern: 'x', details: [] });
    expect(grepCallView({})).toEqual({ pattern: '', details: [] });
  });
});

it('translates search hints without changing technical arguments', () => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    key === 'grep.ui.ignoreCase' ? '忽略大小写' : key === 'grep.ui.matches' ? `${vars?.count} 个匹配项` : fallback;
  expect(grepCallView({ pattern: 'running', path: 'src', glob: '*.ts', ignoreCase: true, limit: 2 }, t)).toEqual({
    pattern: 'running',
    details: ['src', '*.ts', '忽略大小写', '2 个匹配项'],
  });
});

it('translates MCP widget chrome without translating technical arguments or output', async () => {
  const widgetPath = '../src/extensions/workspaces/sessions/(frontend)/tool/grep.mcp';
  const { default: McpWidget }: { default: ComponentType<PoMcpWidgetProps> } = await import(widgetPath);
  const dispose = registerLocaleCatalog('zh-CN', { 'grep.ui.mcpTitle': '搜索文件内容', 'grep.ui.mcpPath': '路径' });
  const props = {
    phase: 'result' as const,
    toolName: 'grep',
    args: { path: '/repo/English.txt', pattern: 'TODO' },
    result: { content: [{ type: 'text' as const, text: 'External English result' }] },
  };
  try {
    for (const [locale, title] of [
      ['en', 'Search file contents'],
      ['zh-CN', '搜索文件内容'],
      ['en', 'Search file contents'],
    ]) {
      setLocale(locale);
      const rendered = renderPlugin(McpWidget, props);
      expect(rendered.error).toBeUndefined();
      expect(rendered.html).toContain(title);
      expect(rendered.html).toContain('/repo/English.txt');
      expect(rendered.html).toContain('External English result');
    }
  } finally {
    dispose();
    resetLocaleForTests();
  }
});
