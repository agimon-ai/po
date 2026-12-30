import { MessageItem } from '@agimon-ai/po-web-components';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import { FindToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/FindToolMessage';
import { LsToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/LsToolMessage';
import { WriteToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/WriteToolMessage';

describe.each([
  ['find', FindToolMessage],
  ['ls', LsToolMessage],
  ['write', WriteToolMessage],
] as const)('%s tool disclosure', (toolName, Component) => {
  it.each([
    { result: { content: [{ type: 'text' as const, text: 'test.ts' }], details: undefined } },
    { running: true },
    { isError: true, output: 'tool failed' },
  ])('shows only its header by default: %j', (state) => {
    const { props } = toolMessagePropsFixture({
      toolName,
      args: { path: 'test.ts', pattern: '*.ts', content: 'one line' },
      ...state,
    });
    const rendered = renderPlugin(Component, props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain(`tool-call-${toolName}`);
    expect(rendered.html).toContain('aria-expanded="false"');
    expect(rendered.html).not.toContain(`tool-result-${toolName}`);

    // The component now observes the locale, so inspect it inside a React render.
    const inspected = renderPlugin(() => {
      const item = Component(props);
      expect(item.props.expandable).toBe(true);
      const opened = item.props.children({ expanded: true });
      expect(opened.props.children[1]).not.toBeNull();
      return item;
    }, props);
    expect(inspected.error).toBeUndefined();
  });

  it.each([
    { result: { content: [{ type: 'text' as const, text: 'a.ts\nb.ts\nc.ts' }], details: undefined } },
    { result: { content: [{ type: 'text' as const, text: 'a.ts' }], details: undefined }, running: true },
    { result: null, running: true },
    { result: null, running: false },
    { isError: true, output: 'tool failed' },
  ])('renders its expanded body: %j', (state) => {
    const { props } = toolMessagePropsFixture({
      toolName,
      args: { path: 'test.ts', pattern: '*.ts', content: 'one\ntwo\nthree' },
      ...state,
    });
    // Expanded bodies come from the render prop, so render it as its own component.
    const rendered = renderPlugin(() => Component(props).props.children({ expanded: true }), props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain(`tool-call-${toolName}`);
    if (state.isError) expect(rendered.html).toContain('tool failed');
  });
});

describe.each([
  ['find', FindToolMessage, 'a-very-long-detail-path/that/must/truncate'],
  ['ls', LsToolMessage, 'a-very-long-detail-path/that/must/truncate'],
  ['write', WriteToolMessage, '8 chars'],
] as const)('%s header nested in a card', (toolName, Component, title) => {
  it('truncates its spans and keeps the full text in a title', () => {
    const { props } = toolMessagePropsFixture({
      toolName,
      args: { path: 'a-very-long-detail-path/that/must/truncate', pattern: '*.ts', limit: 5, content: 'one line' },
      running: true,
    });
    const rendered = renderPlugin(
      () => (
        <MessageItem>
          <Component {...props} />
        </MessageItem>
      ),
      props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toMatch(new RegExp(`class="min-w-0 truncate [^"]*" title="[^"]*${title}`));
    expect(rendered.html).not.toMatch(/shrink-0 text-po-faint/);
  });
});
