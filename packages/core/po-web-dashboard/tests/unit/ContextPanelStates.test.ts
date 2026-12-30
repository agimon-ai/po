// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { contextProjection } from '../../src/web/features/activity/context.fixture';
import { ContextPanelView } from '../../src/web/features/activity/ContextPanel';
import { projectedGroups, type ContextGroup } from '../../src/web/lib/contextComposition';

const render = (groups: readonly ContextGroup[]) =>
  renderToStaticMarkup(createElement(ContextPanelView, { groups, total: 1200, idle: 300, onSelect: () => undefined }));

const unmounts: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
});

/** Mounts the panel and turns the Active only filter off, as a person would. */
async function renderAll(groups: readonly ContextGroup[]): Promise<string> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  unmounts.push(() => act(async () => root.unmount()));
  await act(async () =>
    root.render(createElement(ContextPanelView, { groups, total: 1200, idle: 300, onSelect: () => undefined })),
  );
  const filter = container.querySelector<HTMLButtonElement>('button[aria-label="Active only"]');
  expect(filter?.getAttribute('aria-pressed')).toBe('true');
  await act(async () => filter?.click());
  expect(filter?.getAttribute('aria-pressed')).toBe('false');
  return container.innerHTML;
}

const workflowOff: ContextGroup = {
  id: 'workflow',
  label: 'workflow',
  kind: 'mode',
  detail: '',
  tokens: 0,
  inactiveTokens: 661,
  items: [
    {
      owner: '@agimon-ai/po-workflow',
      name: 'launch_workflow',
      itemKind: 'tool',
      source: 'extension',
      tokens: 661,
      active: false,
    },
  ],
};

describe('context panel active only filter', () => {
  it('hides switched-off rows by default and keeps active ones and the inactive total', () => {
    const html = render(projectedGroups(contextProjection));
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain('context-row-optional-tool');
    expect(html).toContain('data-testid="context-row-read"');
    expect(html).toContain('data-testid="context-inactive"');
  });

  it('drops a group with nothing switched on, and offers to show inactive when nothing is left', () => {
    const html = render([workflowOff]);
    expect(html).not.toContain('context-group-workflow');
    expect(html).toContain('No active tools or skills');
    expect(html).toContain('Show inactive');
  });
});

describe('context panel enabled and off states', () => {
  it('labels a switched-off row Off with what it would add, and leaves enabled rows plain', async () => {
    const html = await renderAll(projectedGroups(contextProjection));
    const off = html.slice(html.indexOf('data-testid="context-row-optional-tool"'));
    expect(off).toContain('>Off<');
    expect(off).toContain('+~300');
    expect(html).not.toContain('(~300)');
    const on = html.slice(
      html.indexOf('data-testid="context-row-read"'),
      html.indexOf('data-testid="context-row-review-component-stories-with-a-long-name"'),
    );
    expect(on).toContain('~800');
    expect(on).not.toContain('Off');
  });

  it('shows a group and owner with nothing switched on as Off instead of a zero subtotal', async () => {
    const html = await renderAll([workflowOff]);
    const start = html.indexOf('data-testid="context-subtotal-workflow"');
    const subtotal = html.slice(start, html.indexOf('</summary>', start));
    expect(subtotal).toContain('Off');
    expect(subtotal).toContain('+~661');
    expect(html).not.toMatch(/>~0</);
  });
});

describe('context panel before the session reports', () => {
  const view = (loading?: boolean) =>
    renderToStaticMarkup(
      createElement(ContextPanelView, { groups: [], total: null, idle: 0, loading, onSelect: () => undefined }),
    );

  it('shows loading rows while the session has not been read yet', () => {
    const html = view(true);
    expect(html).toContain('data-testid="context-loading"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('No composition yet');
  });

  it('shows the empty state once the session is read and reports nothing', () => {
    const html = view(false);
    expect(html).toContain('No composition yet');
    expect(html).not.toContain('context-loading');
  });
});

describe('context panel headline', () => {
  const headline = (requestTokens?: number) =>
    renderToStaticMarkup(
      createElement(ContextPanelView, {
        groups: [],
        total: 6747,
        idle: 0,
        requestTokens,
        systemPrompt: requestTokens === undefined ? undefined : { stage: 'effective', tokens: 5653 },
        onSelect: () => undefined,
      }),
    );

  it('shows what one request carries, split into system prompt and tool definitions that add up to it', () => {
    const html = headline(9833);
    expect(html).toMatch(/data-testid="context-total"[^>]*>~9,833</);
    expect(html).toMatch(/data-testid="context-system-prompt"[\s\S]*?~5,653</);
    expect(html).toMatch(/data-testid="context-tool-definitions"[\s\S]*?~4,180</);
  });

  it('falls back to the row total before the session reports a prompt', () => {
    const html = headline();
    expect(html).toMatch(/data-testid="context-total"[^>]*>~6,747</);
    expect(html).not.toContain('context-tool-definitions');
  });
});
