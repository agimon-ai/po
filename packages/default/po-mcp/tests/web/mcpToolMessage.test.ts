import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  McpToolMessage,
  mcpToolOutputs,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/McpToolMessage';

// The frame itself is exercised in the browser; this covers only where the card puts the result.
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/tool/_components/McpInlineApp', () => ({
  McpInlineApp: () => 'mounted-app',
}));

const app = {
  version: 1,
  resourceUri: 'ui://fixture/standard.html',
  protocol: 'mcp',
  result: { content: [], structuredContent: { invocations: 1 } },
};

const render = (isError: boolean, details: Record<string, unknown> | null) =>
  renderPlugin(
    McpToolMessage,
    toolMessagePropsFixture({
      toolName: 'fixture_standard',
      result: { content: [{ type: 'text', text: 'public result' }], details },
      output: 'public result',
      isError,
    }).props,
  );

describe('MCP tool message collapse', () => {
  it('collects outputs only on request and suppresses the inline app in details', () => {
    const props = toolMessagePropsFixture({
      toolName: 'fixture_standard',
      result: { content: [], details: { app } },
    }).props;
    expect(mcpToolOutputs(props)).toMatchObject([{ id: 'app', title: 'fixture_standard MCP App' }]);
    expect(mcpToolOutputs({ ...props, running: true })).toEqual([]);
    expect(renderPlugin(McpToolMessage, props).html).toContain('mounted-app');
    expect(renderPlugin(McpToolMessage, { ...props, suppressOutputs: true }).html).not.toContain('mounted-app');
    expect(renderPlugin(McpToolMessage, { ...props, suppressOutputs: true }).html).toContain('tool-call-mcp');
    const composed = renderPlugin(
      () =>
        createElement(
          'div',
          null,
          ...mcpToolOutputs(props).map((output) => createElement('section', { key: output.id }, output.content)),
          createElement(McpToolMessage, { ...props, suppressOutputs: true }),
        ),
      {},
    );
    expect(composed.html.match(/mounted-app/gu)).toHaveLength(1);
  });

  it('offers pictures as outputs, but not the text blocks a result carries', () => {
    const props = toolMessagePropsFixture({
      toolName: 'fixture_standard',
      result: {
        content: [
          { type: 'text', text: 'public result' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        details: {
          blocks: [
            { type: 'structured', value: { ok: true } },
            { type: 'resource', uri: 'file:///a.ts', text: 'const a = 1;' },
          ],
        },
      },
    }).props;
    expect(mcpToolOutputs(props).map(({ id }) => id)).toEqual(['image:1']);
  });

  it('keeps a widget result behind the toggle', () => {
    const rendered = render(false, { server: 'fixture', tool: 'standard', app });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-label="expand"');
    expect(rendered.html).not.toContain('tool-result-mcp');
    expect(rendered.includes('public result')).toBe(false);
  });

  it('starts a plain result collapsed behind the toggle', () => {
    const rendered = render(false, null);
    expect(rendered.html).toContain('aria-label="expand"');
    expect(rendered.html).not.toContain('tool-result-mcp');
    expect(rendered.includes('public result')).toBe(false);
  });

  it('starts a failed result collapsed, with the failure in the header', () => {
    const rendered = render(true, null);
    expect(rendered.html).toContain('aria-label="expand"');
    expect(rendered.includes('public result')).toBe(false);
  });
});
