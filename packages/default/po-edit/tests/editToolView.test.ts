import type { PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';

import {
  editCallView,
  editResultView,
  parseDiffRows,
  resultTextLines,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/editToolView';

describe('the edit call view', () => {
  it('counts ranges the way the TUI heading does', () => {
    expect(editCallView({ path: 'a.ts', edits: [{}, {}] })).toEqual({ path: 'a.ts', ranges: '2 ranges' });
    expect(editCallView({ path: 'a.ts', edits: [{}] })).toEqual({ path: 'a.ts', ranges: '1 range' });
    expect(editCallView({})).toEqual({ path: '', ranges: '0 ranges' });
  });
});

describe('the edit result view', () => {
  it("parses Pi's display diff into banded rows", () => {
    expect(parseDiffRows('-12 old\n+12 new\n 13 same\n     ...\nnot a row\t!')).toEqual([
      { marker: '-', lineNumber: '12', content: 'old' },
      { marker: '+', lineNumber: '12', content: 'new' },
      { marker: ' ', lineNumber: '13', content: 'same' },
      { marker: ' ', lineNumber: '', content: '...' },
      { marker: ' ', lineNumber: '', content: 'not a row  !' },
    ]);
  });

  it('takes the diff from the details and sizes the gutter from the widest number', () => {
    const view = editResultView({ content: [], details: { diff: '-9 a\n+100 b', patch: '' } });
    expect(view?.rows).toHaveLength(2);
    expect(view?.gutter).toBe(3);
    expect(editResultView({ content: [], details: { diff: '' } })).toBeUndefined();
    expect(editResultView({ content: [], details: undefined })).toBeUndefined();
    expect(editResultView(null)).toBeUndefined();
  });

  it('reads the message lines for a failed edit', () => {
    expect(
      resultTextLines({ content: [{ type: 'text', text: 'Stale hash\n' }, { type: 'image' }], details: undefined }, ''),
    ).toEqual(['Stale hash']);
    expect(resultTextLines(null, 'a\tb\r\nc')).toEqual(['a  b', 'c']);
  });
});

it('translates range counts without changing the path or diff', () => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    key === 'edit.ui.ranges' ? `${vars?.count} 个范围` : fallback;
  expect(editCallView({ path: 'raw.ts', edits: [{}, {}] }, t)).toEqual({ path: 'raw.ts', ranges: '2 个范围' });
  expect(parseDiffRows('+1 failed')).toEqual([{ marker: '+', lineNumber: '1', content: 'failed' }]);
});

it('translates MCP widget chrome without translating technical arguments or output', async () => {
  const widgetPath = '../src/extensions/workspaces/sessions/(frontend)/tool/edit.mcp';
  const { default: McpWidget }: { default: ComponentType<PoMcpWidgetProps> } = await import(widgetPath);
  const dispose = registerLocaleCatalog('zh-CN', { 'edit.ui.mcpTitle': '编辑文件', 'edit.ui.mcpPath': '路径' });
  const props = {
    phase: 'result' as const,
    toolName: 'edit',
    args: { path: '/repo/English.txt', pattern: 'TODO' },
    result: { content: [{ type: 'text' as const, text: 'External English result' }] },
  };
  try {
    for (const [locale, title] of [
      ['en', 'Edit file'],
      ['zh-CN', '编辑文件'],
      ['en', 'Edit file'],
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
