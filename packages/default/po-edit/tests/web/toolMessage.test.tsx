import { MessageItem } from '@agimon-ai/po-web-components';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { EditToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/EditToolMessage';
import { EditToolMessage as NativeEditToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/EditToolMessage.native';

// These disclosure tests also inspect the returned tree outside a React render.
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...core, useT: () => core.t };
});
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...core, useT: () => core.t };
});
vi.mock('@agimon-ai/po-native-components', async () => {
  const web = await import('@agimon-ai/po-web-components');
  return { ...web, fontOf: (font: { family: string }) => font.family };
});
vi.mock('react-native', () => ({ View: 'div', Text: 'span' }));
vi.mock('react-native-unistyles', async () => {
  const { NATIVE_THEMES } = await import('@agimon-ai/po-theme');
  return { StyleSheet: { create: (factory: (theme: unknown) => unknown) => factory(NATIVE_THEMES.light) } };
});
describe('edit tool disclosure', () => {
  it('does not read or parse the native diff until expanded, and reads the latest result when reopened', () => {
    const diff = vi.fn(() => '-1 old\n+1 new');
    const { props } = toolMessagePropsFixture({
      toolName: 'edit',
      args: { path: 'test.ts', edits: [] },
      result: {
        content: [],
        details: {
          get diff() {
            return diff();
          },
        },
      },
    });
    const item = NativeEditToolMessage(props);
    item.props.children({ expanded: false });
    expect(diff).not.toHaveBeenCalled();
    const expanded = renderPlugin(() => item.props.children({ expanded: true }), props);
    expect(expanded.error).toBeUndefined();
    expect(expanded.html).toContain('new');
    expect(diff).toHaveBeenCalledTimes(1);
    diff.mockReturnValue('+2 updated');
    item.props.children({ expanded: false });
    expect(diff).toHaveBeenCalledTimes(1);
    const reopened = renderPlugin(() => NativeEditToolMessage(props).props.children({ expanded: true }), props);
    expect(reopened.error).toBeUndefined();
    expect(reopened.html).toContain('updated');
    expect(diff).toHaveBeenCalledTimes(2);
    const failed = NativeEditToolMessage({ ...props, isError: true });
    failed.props.children({ expanded: true });
    expect(diff).toHaveBeenCalledTimes(2);
  });

  it.each([
    { result: { content: [], details: { diff: '-1 old\n+1 new' } } },
    { running: true },
    { isError: true, output: 'edit failed' },
  ])('shows only its header by default: %j', (state) => {
    const { props } = toolMessagePropsFixture({ toolName: 'edit', args: { path: 'test.ts', edits: [] }, ...state });
    const rendered = renderPlugin(EditToolMessage, props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('tool-call-edit');
    expect(rendered.html).toContain('aria-expanded="false"');
    expect(rendered.html).not.toContain('tool-result-edit');

    const item = EditToolMessage(props);
    expect(item.props.expandable).toBe(true);
    const opened = item.props.children({ expanded: true });
    expect(opened.props.children[1]).not.toBeNull();

    const nativeItem = NativeEditToolMessage(props);
    expect(nativeItem.props.expandable).toBe(true);
    expect(nativeItem.props.children({ expanded: false }).props.children[1]).toBeNull();
    expect(nativeItem.props.children({ expanded: true }).props.children[1]).not.toBeNull();

    for (const Component of [EditToolMessage, NativeEditToolMessage]) {
      const expanded = renderPlugin((input) => Component(input).props.children({ expanded: true }), props);
      expect(expanded.error).toBeUndefined();
      expect(expanded.html).toContain(state.running ? 'running' : state.isError ? 'edit failed' : 'new');
    }
  });
});

describe('edit header nested in a card', () => {
  it('truncates the ranges and keeps them in a title', () => {
    const { props } = toolMessagePropsFixture({
      toolName: 'edit',
      args: { path: 'src/lib/cn.ts', edits: [{ from: '5#usq', to: '6#eky' }] },
      running: true,
    });
    const rendered = renderPlugin(
      () => (
        <MessageItem>
          <EditToolMessage {...props} />
        </MessageItem>
      ),
      props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toMatch(/class="min-w-0 truncate text-po-faint" title="[^"]+"/);
  });
});
