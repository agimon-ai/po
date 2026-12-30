// @vitest-environment jsdom
import { formatCollisionAwareShortIds } from '@agimon-ai/po-core/web';
import { responseActivityStoreFor } from '@agimon-ai/po-web-dashboard/views';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as stories from '../../src/extensions/(frontend)/template/_components/ChildConversation.stories';
import { DesktopConversationFrame } from '../../src/extensions/(frontend)/template/_components/DesktopSessionWindow';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, Number.parseInt(this.parentElement?.style.width ?? '') || 1000, 700);
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function show(story: typeof stories.TeamWorking) {
  await act(async () => root.render(story.render()));
}
const sheets = () => container.querySelectorAll<HTMLElement>('[data-testid="response-activity-sheet"]');
it('contains each narrow sheet and closes only its window on Escape', async () => {
  await show(stories.SimultaneousDualWindowSheets);
  for (const label of formatCollisionAwareShortIds(['run-8f21', 'run-8f22']).values())
    expect(container.textContent).toContain(label);
  expect(sheets()).toHaveLength(2);
  expect(sheets()[0]?.textContent).not.toContain('Edit source');
  const [first, second] = [...sheets()];
  expect(first!.parentElement).not.toBe(second!.parentElement);
  expect(first!.className).toContain('w-[360px]');
  expect(first!.parentElement?.querySelector('[data-slot="sheet-overlay"]')?.className).toContain('absolute inset-0');
  await act(async () => {
    first!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  expect(sheets()).toHaveLength(1);
  expect(second!.isConnected).toBe(true);
});
it('docks wide sheets without a modal overlay', async () => {
  await show(stories.DesktopDocked1000);
  expect(sheets()).toHaveLength(1);
  expect(container.querySelector('[data-slot="sheet-overlay"]')).toBeNull();
});
it('locks guidance in an unfocused window', async () => {
  await show(stories.DesktopUnfocusedLocked);
  expect(container.querySelector('textarea')?.disabled).toBe(true);
});
it('keeps viewer and dynamic conversations read-only but permits workflow guidance', async () => {
  await show(stories.TeamReadOnlyViewer);
  expect(container.textContent).toContain('Read-only');
  expect(container.querySelector('textarea')).toBeNull();
  await show(stories.DynamicReadOnly);
  expect(container.textContent).toContain('Read-only');
  expect(container.querySelector('textarea')).toBeNull();
  await show(stories.WorkflowStepEmbedded);
  expect(container.querySelector('textarea')?.disabled).toBe(false);
});

it('releases disposed main surfaces without clearing the sibling selection', async () => {
  const frames = (both: boolean) => (
    <>
      {both ? (
        <DesktopConversationFrame focused surfaceId="left">
          First
        </DesktopConversationFrame>
      ) : null}
      <DesktopConversationFrame focused={false} surfaceId="right">
        Second
      </DesktopConversationFrame>
    </>
  );
  await act(async () => root.render(frames(true)));
  const left = responseActivityStoreFor('left');
  const right = responseActivityStoreFor('right');
  for (const store of [left, right]) store.setState(() => ({ sessionId: 'owner', kind: 'run', entryId: 'tool' }));
  await act(async () => root.render(frames(false)));
  expect(left.state).toBeNull();
  expect(right.state?.entryId).toBe('tool');
});
