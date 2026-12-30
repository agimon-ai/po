import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const opener = vi.hoisted(() => ({ createTab: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentPanel.native', () => ({
  authorNativeOpenSourceAction: opener,
}));
vi.mock('@agimon-ai/po-core/native', async () => {
  const core = await import('@agimon-ai/po-core/web');
  return { ...core, useT: () => core.t };
});
vi.mock('@agimon-ai/po-native-components', async () => ({
  ...(await import('@agimon-ai/po-web-components/text')),
  Button: 'Button',
  MessageItem: 'MessageItem',
  MessageItemBody: 'MessageItemBody',
  MessageItemHeader: 'MessageItemHeader',
  MessageItemStatus: 'MessageItemStatus',
  fontOf: (value: unknown) => value,
  toolTone: ({ running, isError }: { running: boolean; isError: boolean }) =>
    running ? 'running' : isError ? 'error' : 'ok',
}));
vi.mock('react-native', () => ({ Text: 'Text' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ line: {}, error: {} }) } }));

import { AuthorToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/AuthorToolMessage.native';
import {
  nativeAuthorToolFile,
  nativeAuthorToolTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/authorToolFile.native';
import describeTool from '../../src/extensions/workspaces/sessions/(frontend)/tool/describe-author-tools.native';
import openTool from '../../src/extensions/workspaces/sessions/(frontend)/tool/open-authoring-file.native';
import useTool from '../../src/extensions/workspaces/sessions/(frontend)/tool/use-author-tools.native';

const result = (details: unknown) => ({ content: [], details });
beforeEach(() => {
  opener.createTab
    .mockReset()
    .mockImplementation(({ path }: { path: string }) => ({ id: `author:${path}`, label: path, panel: () => null }));
});
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  const children =
    typeof node.props.children === 'function'
      ? (node.props.children as (state: { expanded: boolean }) => ReactNode)({ expanded: false })
      : (node.props.children as ReactNode);
  return [node, ...elements(children)];
}

describe('native Author tool declarations', () => {
  it('claims all three tools and opens the completed result for its owning session', () => {
    expect(openTool.tools).toEqual(['open_authoring_file']);
    expect(describeTool.tools).toEqual(['describe_author_tools']);
    expect(useTool.tools).toEqual(['use_author_tools']);
    const tab = openTool.completionTab?.({
      sessionId: 'host/session',
      toolCallId: 'call',
      args: { path: 'untrusted.txt' },
      result: result({ path: 'saved.md', alias: 'file1' }),
    });
    expect(opener.createTab).toHaveBeenCalledExactlyOnceWith({ sessionId: 'host/session', path: 'saved.md' });
    expect(tab).toMatchObject({ id: 'author:saved.md', label: 'file1 · saved.md' });
  });
  it.each([
    null,
    result(null),
    result({}),
    result({ path: 5 }),
    result({ path: '../private' }),
    result({ path: '/private' }),
  ])('ignores missing or unsafe results: %j', (value) => {
    expect(nativeAuthorToolFile(value)).toBeUndefined();
    expect(nativeAuthorToolTab('session', value)).toBeUndefined();
    expect(opener.createTab).not.toHaveBeenCalled();
  });
  it('refuses missing sessions and safely leaves unsupported results without navigation', () => {
    expect(nativeAuthorToolTab(null, result({ path: 'saved.md' }))).toBeUndefined();
    expect(nativeAuthorToolTab(' ', result({ path: 'saved.md' }))).toBeUndefined();
    opener.createTab.mockImplementationOnce(() => {
      throw new Error('Unsupported file type');
    });
    expect(nativeAuthorToolTab('session', result({ path: 'saved.doc' }))).toBeUndefined();
    expect(nativeAuthorToolFile(result({ path: 'saved.md', alias: 5 }))).toEqual({ path: 'saved.md' });
  });
  it('opens a ready document through both host tab actions, never from requested args', () => {
    const fixture = toolMessagePropsFixture({
      toolName: 'open_authoring_file',
      sessionId: 'session',
      args: { path: 'request.md' },
      result: result({ path: 'saved.md' }),
    });
    const tree = AuthorToolMessage(fixture.props);
    const button = elements(tree).find((element) => (element.type as unknown) === 'Button');
    expect(button).toBeDefined();
    (button!.props.onPress as () => void)();
    expect(fixture.actions.map((entry) => entry.action)).toEqual(['openTransientTab', 'openTab']);
    expect(opener.createTab).toHaveBeenCalledWith({ sessionId: 'session', path: 'saved.md' });
  });
  it.each([{ running: true }, { isError: true }, { sessionId: null }])(
    'never exposes open while incomplete, failed or unbound: %j',
    (state) => {
      const fixture = toolMessagePropsFixture({
        toolName: 'open_authoring_file',
        sessionId: 'session',
        result: result({ path: 'saved.md' }),
        ...state,
      });
      expect(elements(AuthorToolMessage(fixture.props)).some((element) => (element.type as unknown) === 'Button')).toBe(
        false,
      );
      expect(opener.createTab).not.toHaveBeenCalled();
    },
  );
  it('shows shared outcome and expansion state for native describe/use cards', () => {
    for (const toolName of ['describe_author_tools', 'use_author_tools']) {
      const fixture = toolMessagePropsFixture({
        toolName,
        args: { name: 'file1/replace' },
        output: Array.from({ length: 10 }, (_, index) => `Line ${index}`).join('\n'),
      });
      const tree = AuthorToolMessage(fixture.props);
      expect(tree.props.expandable).toBe(true);
      expect(elements(tree).some((element) => element.props.expands === true)).toBe(true);
    }
  });
});
