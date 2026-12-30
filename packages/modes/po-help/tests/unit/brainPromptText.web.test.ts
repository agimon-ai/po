// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import {
  BrainView,
  type BrainViewProps,
  type PromptTextQuery,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView';
import * as stories from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView.stories';
import type { BrainSessionGraph } from '../../src/types/brainGraph';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.body.innerHTML = '';
});

/** The real BrainView props the Prompt story passes through its themed wrapper. */
function storyProps(): BrainViewProps {
  const target = stories.Prompt.render() as { type: (props: unknown) => ReactNode; props: unknown };
  let themed: { props: { children: { props: BrainViewProps } } } | undefined;
  renderToStaticMarkup(
    createElement(() => {
      themed = target.type(target.props) as typeof themed;
      return null;
    }),
  );
  return themed!.props.children.props;
}

function button(label: string) {
  return [...document.querySelectorAll('button')].find((node) => node.textContent === label);
}

it('drops shown or pending section text when the revision moves, and never reveals it unasked', async () => {
  const base = storyProps();
  const prompt = base.prompt as BrainSessionGraph;
  const first = prompt.revision!;
  const signals: AbortSignal[] = [];
  let finish: ((text: string) => void) | undefined;
  const onReadPromptText = vi.fn((_input: PromptTextQuery, signal: AbortSignal) => {
    signals.push(signal);
    return signals.length === 1
      ? Promise.resolve('Section body')
      : new Promise<string>((resolve) => {
          finish = resolve;
        });
  });
  const host = document.createElement('div');
  document.body.append(host);
  let root = createRoot(host);
  const render = (revision: number) =>
    act(async () =>
      root.render(createElement(BrainView, { ...base, prompt: { ...prompt, revision }, onReadPromptText })),
    );

  await render(first);
  await act(async () => button('Show text')!.click());
  expect(document.querySelector('pre')?.textContent).toBe('Section body');

  // A new revision drops the text and the section; going back to the old one brings neither back.
  await render(first + 1);
  expect(document.querySelector('pre')).toBeNull();
  expect(button('Show text')).toBeUndefined();
  await render(first);
  expect(document.querySelector('pre')).toBeNull();
  expect(button('Show text')).toBeUndefined();

  // A read still in flight is aborted and its late answer is ignored.
  await act(async () => root.unmount());
  root = createRoot(host);
  await render(first);
  await act(async () => button('Show text')!.click());
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  await render(first + 1);
  expect(signals[1]!.aborted).toBe(true);
  await act(async () => finish!('Late body'));
  expect(document.body.textContent).not.toContain('Late body');

  await act(async () => root.unmount());
});

it('reads one contribution of the selected section, and says why a rewritten one has no text', async () => {
  const base = storyProps();
  const prompt = base.prompt as BrainSessionGraph;
  const owner = { kind: 'hook' as const, sources: ['@agimon-ai/po-plan'], name: 'plan' };
  const contributions = [
    {
      id: 'kept',
      section: 'po-hooks',
      owner,
      operation: 'append' as const,
      attribution: 'exact' as const,
      span: { start: 0, end: 4 },
      tokens: 4,
    },
    {
      id: 'lost',
      section: 'po-hooks',
      owner,
      operation: 'append' as const,
      attribution: 'unavailable' as const,
      span: null,
      tokens: 9,
    },
    {
      id: 'other',
      section: 'elsewhere',
      owner,
      operation: 'base' as const,
      attribution: 'exact' as const,
      span: { start: 0, end: 1 },
      tokens: 1,
    },
  ];
  const onReadPromptText = vi.fn(async () => 'Contribution body');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(BrainView, { ...base, prompt: { ...prompt, contributions }, onReadPromptText })),
  );
  expect(document.body.textContent).toContain('Contributions (2)');
  expect(document.body.textContent).toContain('plan: ~4 tokens, append');
  expect(document.body.textContent).toContain('cannot be shown on its own');
  const buttons = [...document.querySelectorAll('button')].filter((node) => node.textContent === 'Show text');
  // One for the section and one for the contribution that still has its own span.
  expect(buttons).toHaveLength(2);
  await act(async () => buttons[1]!.click());
  expect(onReadPromptText).toHaveBeenCalledWith(
    { revision: prompt.revision, contribution: 'kept' },
    expect.any(AbortSignal),
  );
  expect(document.querySelector('pre[aria-label="Contribution text"]')?.textContent).toBe('Contribution body');
  await act(async () => root.unmount());
});
