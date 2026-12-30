/// <reference types="node" />
import { createRequire } from 'node:module';

import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ArtifactMoveToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/ArtifactMoveToolMessage';

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };
let host: HTMLElement;
let root: Root;
let close: () => void;

beforeEach(() => {
  const dom = new JSDOM('<div id="root"></div>');
  close = () => dom.window.close();
  for (const name of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver', 'getComputedStyle'] as const)
    vi.stubGlobal(name, dom.window[name]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.getElementById('root')!;
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  close();
  vi.unstubAllGlobals();
});

function renderOpen(
  overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>,
  openPage?: (pageId: string, itemId?: string) => void,
) {
  const { props } = toolMessagePropsFixture({
    toolName: 'artifacts_move_to_space',
    args: { path: 'out/report.md', space: 'team' },
    ...overrides,
  });
  act(() => root.render(<ArtifactMoveToolMessage {...props} openPage={openPage} />));
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click());
}

it('opens the settled reference in Space and says when the session copy was kept', () => {
  const openPage = vi.fn();
  renderOpen(
    {
      result: {
        content: [],
        details: { path: 'p', reference: 'space:team/report.md', partial: 'removal failed at /Users/x' },
      },
    },
    openPage,
  );
  const body = host.querySelector('[data-testid="tool-result-artifacts_move_to_space"]')?.textContent ?? '';
  expect(body).toContain('space:team/report.md (session copy kept)');
  expect(body).not.toContain('/Users/x');
  act(() => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Open in Space')?.click());
  expect(openPage).toHaveBeenCalledWith('space', 'space:team/report.md');
});

it('fails without showing the raw error', () => {
  renderOpen({ isError: true, result: { content: [{ type: 'text', text: 'EACCES /Users/x/secret' }], details: null } });
  const body = host.querySelector('[data-testid="tool-result-artifacts_move_to_space"]')?.textContent ?? '';
  expect(body).toBe("Po couldn't move this file.");
});

it('keeps an older result without details as text and offers no action', () => {
  renderOpen(
    { result: { content: [{ type: 'text', text: 'Moved to space:team/report.md' }], details: null } },
    vi.fn(),
  );
  const body = host.querySelector('[data-testid="tool-result-artifacts_move_to_space"]')?.textContent ?? '';
  expect(body).toBe('Moved to space:team/report.md');
  expect(host.textContent).not.toContain('Open in Space');
});
