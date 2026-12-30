import { defineWebPlugin, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { nestedToolCard, toolActivitySummaries, toolOutputDescriptors } from '../../src/web/features/session/ToolCard';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import type { ToolEntry } from '../../src/web/lib/sessionModel';

const parent: ToolEntry = {
  kind: 'tool',
  id: 'e1',
  toolCallId: 'call-1',
  name: 'exec',
  args: {},
  argSummary: '',
  result: null,
  output: '',
  isError: false,
  running: false,
};

let seen: ToolMessageRenderProps | undefined;

function TaskCard(props: ToolMessageRenderProps) {
  seen = props;
  return createElement('b', { 'data-card': props.toolName }, props.output);
}

afterEach(() => {
  resetWebPlugins();
  seen = undefined;
});

const call = (toolName: string) => ({
  toolName,
  args: { action: 'list' },
  result: { content: [{ type: 'text', text: 'two tasks' }], details: { action: 'list' } },
  isError: false,
});

describe('nestedToolCard', () => {
  it('draws the owning plugin card from the recorded args and result, with no renderTool of its own', () => {
    installWebPlugins([defineWebPlugin({ id: 'tasks', toolRenderers: [{ tools: ['task'], message: TaskCard }] })]);
    const node = nestedToolCard(parent, call('task'), {} as never, { a: 'b' });
    expect(renderToStaticMarkup(node)).toBe('<b data-card="task">two tasks</b>');
    expect(seen).toMatchObject({
      toolCallId: 'call-1:task',
      toolName: 'task',
      args: { action: 'list' },
      statuses: { a: 'b' },
      output: 'two tasks',
      running: false,
      isError: false,
    });
    expect(seen).not.toHaveProperty('renderTool');
  });

  it('returns null when no plugin claims the tool, so the exec row keeps its own', () => {
    installWebPlugins([defineWebPlugin({ id: 'tasks', toolRenderers: [{ tools: ['task'], message: TaskCard }] })]);
    expect(nestedToolCard(parent, call('browser_click'), {} as never, {})).toBeNull();
  });

  it('follows the parent suppressOutputs, so a lifted output does not mount twice', () => {
    installWebPlugins([defineWebPlugin({ id: 'tasks', toolRenderers: [{ tools: ['task'], message: TaskCard }] })]);
    renderToStaticMarkup(nestedToolCard(parent, call('task'), {} as never, {}, true));
    expect(seen?.suppressOutputs).toBe(true);
  });

  it("lets the parent's outputs reach the nested tool's own collection", () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'nest',
        toolRenderers: [
          {
            tools: ['exec'],
            message: TaskCard,
            outputs: (props) => props.toolOutputs?.(call('task')) ?? [],
          },
          { tools: ['task'], message: TaskCard, outputs: () => [{ id: 'app', title: 'task App', content: null }] },
        ],
      }),
    ]);
    expect(toolOutputDescriptors(parent, {} as never, {}).map(({ id }) => id)).toEqual(['call-1:app']);
  });
});

it('collects nested activity without mounting cards and skips a broken provider', () => {
  installWebPlugins([
    defineWebPlugin({
      id: 'test-activity-summaries',
      toolRenderers: [
        {
          tools: ['exec'],
          message: TaskCard,
          activity: (props) => ['missing', 'broken', 'task'].flatMap((name) => props.toolActivity?.(call(name)) ?? []),
        },
        {
          tools: ['broken'],
          message: TaskCard,
          activity: () => {
            throw new Error('broken summary');
          },
        },
        {
          tools: ['task'],
          message: TaskCard,
          activity: (props) => (props.toolActivity ? [] : [`${props.toolName}: ${props.output}`]),
        },
      ],
    }),
  ]);
  expect(toolActivitySummaries(parent, {} as never, {})).toEqual(['task: two tasks']);
  expect(seen).toBeUndefined();
});
