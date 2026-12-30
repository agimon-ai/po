import type { PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';

import { readCallView, resultImages } from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/readToolView';

describe('the read call view', () => {
  it('lists the path, offset, and limit the way the TUI heading does', () => {
    expect(readCallView({ path: 'src/a.ts', offset: 3, limit: 20 })).toEqual({
      path: 'src/a.ts',
      details: ['from 3', '20 lines'],
    });
    expect(readCallView({ path: 'src/a.ts' })).toEqual({ path: 'src/a.ts', details: [] });
    expect(readCallView({ offset: 'x' })).toEqual({ path: '', details: [] });
  });
});

describe('the read result images', () => {
  it('keeps only image blocks in a format both cards can draw', () => {
    expect(
      resultImages([
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
        { type: 'image', data: 'BBB', mimeType: 'image/svg+xml' },
        { type: 'image', data: 7, mimeType: 'image/png' },
        { type: 'text', text: 'hi' },
        null,
        ['image'],
        'image',
      ]),
    ).toEqual([{ data: 'AAA', mimeType: 'image/png' }]);
  });
});

it('translates range hints without changing file paths or image data', () => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    key === 'read.ui.fromLine' ? `从第 ${vars?.line} 行开始` : key === 'read.ui.lines' ? `${vars?.count} 行` : fallback;
  expect(readCallView({ path: 'running.ts', offset: 3, limit: 2 }, t)).toEqual({
    path: 'running.ts',
    details: ['从第 3 行开始', '2 行'],
  });
  expect(resultImages([{ type: 'image', data: 'RAW', mimeType: 'image/png' }])).toEqual([
    { data: 'RAW', mimeType: 'image/png' },
  ]);
});

it('translates MCP widget chrome without translating technical arguments or output', async () => {
  const widgetPath = '../src/extensions/workspaces/sessions/(frontend)/tool/read.mcp';
  const { default: McpWidget }: { default: ComponentType<PoMcpWidgetProps> } = await import(widgetPath);
  const dispose = registerLocaleCatalog('zh-CN', { 'read.ui.mcpTitle': '读取文件', 'read.ui.mcpPath': '路径' });
  const props = {
    phase: 'result' as const,
    toolName: 'read',
    args: { path: '/repo/English.txt', pattern: 'TODO' },
    result: { content: [{ type: 'text' as const, text: 'External English result' }] },
  };
  try {
    for (const [locale, title] of [
      ['en', 'Read file'],
      ['zh-CN', '读取文件'],
      ['en', 'Read file'],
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
