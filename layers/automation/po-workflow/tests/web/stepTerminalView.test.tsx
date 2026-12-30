// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import {
  StepTerminalView,
  type StepTerminalViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/StepTerminalPanel';
import { running } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function mount(props: StepTerminalViewProps) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(StepTerminalView, props)));
  return host;
}

const target = {
  workspace: running.workspace,
  runKey: running.runKey,
  job: 'build',
  step: 'edit token.ts',
  status: 'running' as const,
};

it('renders step status, copy, open session, jump-to-latest, and steer submission', async () => {
  const onSteer = vi.fn(async () => ({}));
  const onOpenSession = vi.fn();
  const host = mount({
    run: running,
    target,
    lines: ['line 1', 'line 2'],
    capabilities: { readable: true, writable: true, resizable: true },
    pinned: false,
    onSteer,
    onOpenSession,
  });

  expect(host.querySelector('[data-testid="step-terminal-stage"]')?.textContent).toContain('Running');
  expect(host.querySelector('[data-testid="step-terminal-copy"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="step-terminal-jump-latest"]')).not.toBeNull();

  act(() => (host.querySelector('[data-testid="step-open-session"]') as HTMLButtonElement).click());
  expect(onOpenSession).toHaveBeenCalledTimes(1);

  const input = host.querySelector('[data-testid="step-steer-input"]') as HTMLInputElement;
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    nativeSetter?.call(input, 'focus on token expiry');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    host
      .querySelector('[data-testid="step-steer-form"]')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  expect(onSteer).toHaveBeenCalledWith('focus on token expiry');
  expect(host.querySelector('[data-testid="step-steer-feedback"]')?.textContent).toContain('Guidance sent to step.');
});

it('shows disconnected alert with inline Retry and hides steer when stream closes', () => {
  const onRetry = vi.fn();
  const host = mount({
    run: running,
    target,
    lines: ['last line'],
    closed: "The run's screen stream disconnected.",
    onRetry,
    onSteer: async () => ({}),
  });

  expect(host.querySelector('[data-testid="step-terminal-disconnected"]')?.textContent).toContain('disconnected');
  expect(host.querySelector('[data-testid="step-steer-form"]')).toBeNull();
  act(() => (host.querySelector('[data-testid="step-terminal-retry"]') as HTMLButtonElement).click());
  expect(onRetry).toHaveBeenCalledTimes(1);
});
