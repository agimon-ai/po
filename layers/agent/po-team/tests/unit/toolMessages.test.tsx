// @vitest-environment jsdom
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IntercomToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/IntercomToolMessage';
import { StartSessionToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/StartSessionToolMessage';
import { SubagentToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/SubagentToolMessage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
});

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

describe('po-team web tool messages', () => {
  it('opens a run thread tab on row click and guards footer when sessionId is null', () => {
    const openTransientTab = vi.fn();
    const base = toolMessagePropsFixture({
      toolName: 'subagent',
      args: { action: 'run', requests: [{ agent: 'reviewer', task: 'check diff' }] },
      result: {
        content: [{ type: 'text', text: 'Started 1/1' }],
        details: { outcomes: [{ agent: 'reviewer', task: 'check diff', runId: 'run-42' }] },
      },
      output: 'Started 1/1',
    }).props;

    const container = mount(createElement(SubagentToolMessage, { ...base, openTransientTab }));
    const rowButton = container.querySelector('[data-testid="tool-result-subagent-row"] button') as HTMLButtonElement;
    expect(rowButton).not.toBeNull();
    act(() => rowButton.click());
    expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'subagents-run-run-42' }));
    expect(container.querySelector('[data-testid="tool-result-subagent-open"]')).not.toBeNull();

    const detached = mount(createElement(SubagentToolMessage, { ...base, sessionId: null, openTransientTab }));
    expect(detached.querySelector('[data-testid="tool-result-subagent-open"]')).toBeNull();
    expect(detached.querySelector('[data-testid="tool-result-subagent-row"] button')).toBeNull();
  });

  it('allows expanding multi-line error results and displays the collapsed more-lines cue', () => {
    const longError = Array.from({ length: 16 }, (_, index) => `error line ${index + 1}`).join('\n');
    const subagentProps = toolMessagePropsFixture({
      toolName: 'subagent',
      args: { action: 'stop', id: 'run-0000' },
      output: longError,
      isError: true,
    }).props;
    const subagentEl = mount(createElement(SubagentToolMessage, subagentProps));
    expect(subagentEl.textContent).toContain('run-0000');
    expect(subagentEl.textContent).toContain('4 more line(s)');
    const toggle = subagentEl.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    act(() => toggle.click());
    expect(subagentEl.textContent).toContain('error line 16');

    const intercomProps = toolMessagePropsFixture({
      toolName: 'intercom',
      args: { action: 'send', to: 'ghost', message: 'ping' },
      output: longError,
      isError: true,
    }).props;
    const intercomEl = mount(createElement(IntercomToolMessage, intercomProps));
    expect(intercomEl.textContent).toContain('4 more line(s)');
    const intercomToggle = intercomEl.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
    expect(intercomToggle).not.toBeNull();
  });

  it('renders structured members and pending rows without raw intercom JSON syntax', () => {
    const membersProps = toolMessagePropsFixture({
      toolName: 'intercom',
      args: { action: 'members' },
      result: {
        content: [{ type: 'text', text: 'raw text' }],
        details: {
          members: [
            { name: 'main', role: 'main' },
            { name: 'reviewer', agent: 'po-reviewer', inline: true },
          ],
        },
      },
      output: 'raw text',
    }).props;
    const membersEl = mount(createElement(IntercomToolMessage, membersProps));
    expect(membersEl.querySelectorAll('[data-testid="tool-result-intercom-row"]')).toHaveLength(2);
    expect(membersEl.textContent).toContain('Inline');

    const pendingProps = toolMessagePropsFixture({
      toolName: 'intercom',
      args: { action: 'pending' },
      result: {
        content: [{ type: 'text', text: '- ask-7: from main. Reply with intercom({ action: "reply" })' }],
        details: { pending: [{ id: 'ask-7', from: 'main' }] },
      },
      output: '- ask-7: from main. Reply with intercom({ action: "reply" })',
    }).props;
    const pendingEl = mount(createElement(IntercomToolMessage, pendingProps));
    expect(pendingEl.querySelectorAll('[data-testid="tool-result-intercom-row"]')).toHaveLength(1);
    expect(pendingEl.textContent).not.toContain('Reply with intercom');
    expect(pendingEl.textContent).toContain('ask-7');
  });

  it('renders Open session only when openSession is provided and warns on promptError', () => {
    const openSession = vi.fn();
    const base = toolMessagePropsFixture({
      toolName: 'start_session',
      args: { name: 'Release', brief: 'Check build' },
      result: {
        content: [{ type: 'text', text: 'Session started' }],
        details: { sessionId: 'sess-99', promptError: 'Initial prompt timed out' },
      },
      output: 'Session started',
    }).props;

    const withOpen = mount(createElement(StartSessionToolMessage, { ...base, openSession }));
    expect(withOpen.querySelector('[data-testid="start-session-prompt-error"]')?.textContent).toContain(
      'Initial prompt timed out',
    );
    const openBtn = withOpen.querySelector('[data-testid="tool-result-start-session-open"]') as HTMLButtonElement;
    expect(openBtn).not.toBeNull();
    act(() => openBtn.click());
    expect(openSession).toHaveBeenCalledWith('sess-99');

    const withoutOpen = mount(createElement(StartSessionToolMessage, { ...base, openSession: undefined }));
    expect(withoutOpen.querySelector('[data-testid="tool-result-start-session-open"]')).toBeNull();
  });
});
