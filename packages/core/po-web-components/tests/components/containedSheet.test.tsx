// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { Sheet, SheetContent, SheetTitle, SheetDescription } from '../../src/components/Sheet';

it('routes Escape to the targeted contained sheet even when another sheet is the top Radix layer', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rootNode = document.createElement('div');
  const frames = [document.createElement('div'), document.createElement('div')];
  document.body.append(rootNode, ...frames);
  const root = createRoot(rootNode);
  const changes = [vi.fn(), vi.fn()];
  try {
    await act(async () =>
      root.render(
        frames.map((frame, index) => (
          <Sheet key={index} modal={false} open onOpenChange={changes[index]}>
            <SheetContent contained container={frame}>
              <SheetTitle>Activity</SheetTitle>
              <SheetDescription>Tools</SheetDescription>
              <button>Read</button>
            </SheetContent>
          </Sheet>
        )),
      ),
    );
    const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(escape());
    });
    expect(changes[0]).not.toHaveBeenCalled();
    expect(changes[1]).not.toHaveBeenCalled();
    await act(async () => {
      frames[0]!.querySelector('button')!.dispatchEvent(escape());
    });
    expect(changes[0]).toHaveBeenCalledExactlyOnceWith(false);
    expect(changes[1]).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    rootNode.remove();
    frames.forEach((frame) => frame.remove());
  }
});
