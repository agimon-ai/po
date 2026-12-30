// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { nestedToolCard, ToolCard } from '../../src/web/features/session/ToolCard';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { pluginSlotProps } from '../../src/web/lib/pluginSlotProps';
import type { ToolEntry } from '../../src/web/lib/sessionModel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WIRE = /\d+#[a-z]{3}\||>>|@file /u;
const HASHLINE = [
  '@file src/a.ts#abcd1234',
  ...Array.from({ length: 20 }, (_, index) => `>> ${String(index + 1)}#abc|line ${String(index + 1)}`),
].join('\n');

const slotProps = pluginSlotProps(
  's1',
  () => undefined,
  {},
  { open: () => undefined, close: () => undefined },
  () => undefined,
  () => undefined,
);

function entry(output: string): ToolEntry {
  return {
    kind: 'tool',
    id: 'e1',
    toolCallId: 'call-1',
    name: 'unclaimed',
    args: {},
    argSummary: 'src',
    result: { content: [{ type: 'text', text: output }], details: null },
    output,
    isError: false,
    running: false,
  };
}

async function mount(node: ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return { container, unmount: () => act(async () => root.unmount()) };
}

afterEach(() => resetWebPlugins());

describe('host tool output', () => {
  it('shows hashline output without wire tokens, keeps headings, clips to 12 lines and expands', async () => {
    const { container, unmount } = await mount(
      createElement(ToolCard, { entry: entry(HASHLINE), slotProps, statuses: {} }),
    );
    const output = container.querySelector('[data-testid="tool-output"]');
    expect(output?.tagName).toBe('DIV');
    expect(output?.textContent).not.toMatch(WIRE);
    expect(output?.textContent).toContain('a.ts');
    expect(output?.textContent).toContain('line 11');
    // Gutter numbers run into the text, so check the last line rather than the first hidden one.
    expect(output?.textContent).not.toContain('line 20');
    expect(container.textContent).toContain('show 9 more');
    await act(async () => container.querySelector<HTMLElement>('[aria-expanded]')?.click());
    expect(container.querySelector('[data-testid="tool-output"]')?.textContent).toContain('line 20');
    await unmount();
  });

  it('keeps other output as preformatted text', async () => {
    const { container, unmount } = await mount(
      createElement(ToolCard, { entry: entry('plain\nresult'), slotProps, statuses: {} }),
    );
    const output = container.querySelector('[data-testid="tool-output"]');
    expect(output?.tagName).toBe('PRE');
    expect(output?.textContent).toBe('plain\nresult');
    await unmount();
  });

  it('strips wire tokens when a nested renderer fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    installWebPlugins([
      defineWebPlugin({
        id: 'broken',
        toolRenderers: [
          {
            tools: ['grep'],
            message: () => {
              throw new Error('boom');
            },
          },
        ],
      }),
    ]);
    const call = { toolName: 'grep', args: {}, result: { content: [{ type: 'text' as const, text: HASHLINE }] } };
    const { container, unmount } = await mount(nestedToolCard(entry(''), call as never, slotProps, {}));
    expect(container.textContent).toContain('line 20');
    expect(container.textContent).not.toMatch(WIRE);
    expect(container.querySelector('pre')).toBeNull();
    await unmount();
  });
});
