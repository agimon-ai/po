import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { isValidElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { StartSessionToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/StartSessionToolMessage';
import startSessionToolRenderer from '../../src/extensions/workspaces/sessions/(frontend)/tool/start_session.web';

function textContent(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement<{ children?: ReactNode; role?: string }>(node))
    return `${node.props.role ? `role="${node.props.role}"` : ''}${textContent(node.props.children)}`;
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

const props = toolMessagePropsFixture({
  toolName: 'start_session',
  args: { name: 'Review', brief: 'Check release', workspaceId: 'workspace-target' },
  result: { content: [], details: { sessionId: 'session-created' } },
}).props;

describe('start_session renderer', () => {
  it('registers and renders targeted starts', () => {
    expect(startSessionToolRenderer.message).toBe(StartSessionToolMessage);
    const html = textContent(StartSessionToolMessage(props));
    for (const text of ['Review', 'Check release', 'workspace-target', 'session-created', 'Session started'])
      expect(html).toContain(text);
  });
  it('does not show stale success while running or failed', () => {
    const running = textContent(StartSessionToolMessage({ ...props, running: true }));
    expect(running).toContain('Starting session');
    expect(running).not.toContain('session-created');
    const failed = textContent(StartSessionToolMessage({ ...props, isError: true, output: 'Workspace unavailable' }));
    expect(failed).toContain('Workspace unavailable');
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain('session-created');
  });
  it('accepts an omitted workspace and malformed result', () => {
    const html = textContent(
      StartSessionToolMessage({
        ...props,
        args: { name: 'Review', brief: 'Check release' },
        result: { content: [], details: null },
        output: 'Waiting for response',
      }),
    );
    expect(html).not.toContain('Workspace:');
    expect(html).toContain('Waiting for response');
  });
});

vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...actual, useT: () => actual.t };
});

it('reads the active locale when a visible session renderer is rendered again', () => {
  const remove = registerLocaleCatalog('zh-CN', {
    'team.ui.sessionStarted': '会话已启动',
    'team.ui.startingSession': '正在启动会话',
  });
  try {
    setLocale('zh-CN');
    expect(textContent(StartSessionToolMessage(props))).toContain('会话已启动');
    expect(textContent(StartSessionToolMessage({ ...props, running: true }))).toContain('正在启动会话');
    expect(textContent(StartSessionToolMessage(props))).toContain('session-created');
    setLocale('en');
    expect(textContent(StartSessionToolMessage(props))).toContain('Session started');
  } finally {
    setLocale('en');
    remove();
  }
});
