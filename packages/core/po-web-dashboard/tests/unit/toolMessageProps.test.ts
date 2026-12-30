import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

import { ToolCard, toolOutputDescriptors } from '../../src/web/features/session/ToolCard';
import { installWebPlugins, resetWebPlugins, startPluginDefinitions } from '../../src/web/lib/pluginRegistry';
import { pluginSlotProps } from '../../src/web/lib/pluginSlotProps';
import type { ToolEntry } from '../../src/web/lib/sessionModel';
import { toolMessageProps } from '../../src/web/lib/toolMessageProps';

describe('toolMessageProps', () => {
  it('hands a tool message the slot actions plus the call and its newest result', () => {
    const openTab = (): void => undefined;
    const slotProps = pluginSlotProps(
      's1',
      openTab,
      {},
      { open: () => undefined, close: () => undefined },
      () => undefined,
      () => undefined,
    );
    const entry: ToolEntry = {
      kind: 'tool',
      id: 'e1',
      toolCallId: 'call-1',
      name: 'bash',
      args: { command: 'ls' },
      argSummary: 'ls',
      result: { content: [{ type: 'text', text: 'a' }], details: { tail: 'a' } },
      output: 'a',
      isError: false,
      running: true,
    };
    resetWebPlugins();
    const richEntry: ToolEntry = {
      ...entry,
      result: { content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }], details: null },
    };
    expect(toolOutputDescriptors(richEntry, slotProps, {})).toMatchObject([
      { id: 'call-1:attachment:0', title: 'bash-result-1' },
    ]);
    expect(renderPlugin(ToolCard, { entry: richEntry, slotProps, statuses: {} }).html).toContain('tool-output-image');
    expect(
      renderPlugin(ToolCard, { entry: richEntry, slotProps, statuses: {}, suppressOutputs: true }).html,
    ).not.toContain('tool-output-image');
    // Inline text never becomes a slide, so the card keeps it when the gallery lifts the files out.
    const mixedEntry: ToolEntry = {
      ...entry,
      result: {
        content: [
          { type: 'resource', resource: { uri: 'file:///notes.txt', mimeType: 'text/plain', text: 'inline notes' } },
          { type: 'resource', resource: { uri: 'file:///plan.pdf', mimeType: 'application/pdf', blob: 'eA==' } },
        ],
        details: null,
      },
    };
    const mixed = toolOutputDescriptors(mixedEntry, slotProps, {});
    expect(mixed.map(({ title }) => title)).toEqual(['plan.pdf']);
    expect(renderPlugin(() => mixed[0]!.content, {}).html).toContain('tool-output-pdf');
    const mixedCard = renderPlugin(ToolCard, {
      entry: mixedEntry,
      slotProps,
      statuses: {},
      suppressOutputs: true,
    }).html;
    expect(mixedCard).toContain('inline notes');
    expect(mixedCard).not.toContain('tool-output-pdf');
    let collections = 0;
    installWebPlugins([
      {
        id: 'owner',
        toolRenderers: [
          {
            tools: ['bash'],
            message: (props) => createElement('span', null, props.suppressOutputs ? 'details only' : 'rich default'),
            outputs: () => {
              collections++;
              return [{ id: 'widget', title: 'Widget', content: createElement('span', null, 'widget') }];
            },
          },
        ],
      },
    ]);
    expect(renderPlugin(ToolCard, { entry, slotProps, statuses: {} }).html).toContain('rich default');
    expect(collections).toBe(0);
    expect(renderPlugin(ToolCard, { entry, slotProps, statuses: {}, suppressOutputs: true }).html).toContain(
      'details only',
    );
    expect(toolOutputDescriptors(entry, slotProps, {})).toMatchObject([{ id: 'call-1:widget', title: 'Widget' }]);
    expect(collections).toBe(1);
    resetWebPlugins();
    installWebPlugins([
      {
        id: 'broken-output',
        toolRenderers: [
          {
            tools: ['bash'],
            message: () => createElement('span', null, 'original result remains reachable'),
            outputs: () => {
              throw new Error('broken provider');
            },
          },
        ],
      },
    ]);
    const fallback = toolOutputDescriptors(entry, slotProps, {});
    expect(fallback).toMatchObject([{ id: 'call-1:output-unavailable', title: 'Output unavailable' }]);
    const fallbackMarkup = renderPlugin(() => fallback[0]!.content, {}).html;
    expect(fallbackMarkup).toContain('original result remains reachable');
    expect(fallbackMarkup).toContain('role="alert"');
    resetWebPlugins();
    const stop = startPluginDefinitions(
      [
        {
          id: 'mcp',
          start: (runtime) =>
            runtime.registerMcpAppRenderer?.(({ toolCallId }) => createElement('span', null, toolCallId)),
        },
      ],
      {
        mount: { scope: 'session', workspaceId: 'w1', sessionId: 's1' },
        sendSessionFrame: () => undefined,
        sendHubFrame: () => undefined,
        invokeServerMethod: async () => undefined,
        onHubConnected: () => () => undefined,
      },
    );
    expect(slotProps.renderMcpApp?.({ key: 'app', toolCallId: 'app-call' })).toEqual(
      createElement('span', null, 'app-call'),
    );
    stop();
    expect(slotProps.renderMcpApp?.({ key: 'app', toolCallId: 'app-call' })).toBeNull();
    const props = toolMessageProps(slotProps, entry, { 'po-mcp': 'github' });
    expect(props).toMatchObject({
      sessionId: 's1',
      toolCallId: 'call-1',
      toolName: 'bash',
      args: { command: 'ls' },
      statuses: { 'po-mcp': 'github' },
      result: entry.result,
      output: 'a',
      running: true,
      isError: false,
    });
    expect(props.openTab).toBe(openTab);
    expect(props.sendSessionFrame).toBe(slotProps.sendSessionFrame);
    expect(props.renderSlot).toBe(slotProps.renderSlot);
    expect(props.slotData).toBe(slotProps.slotData);
  });
});
