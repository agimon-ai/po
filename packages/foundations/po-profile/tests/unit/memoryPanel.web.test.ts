// @vitest-environment jsdom
import { resetLocaleForTests } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MemoryPanel } from '../../src/extensions/(frontend)/_components/ProfileSocial';
import type { SocialMemoryItem } from '../../src/extensions/(frontend)/_components/profileSocialTypes';

const roots: { unmount(): void }[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  await act(async () => {
    roots.splice(0).forEach((root) => root.unmount());
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  resetLocaleForTests();
});

const items: readonly SocialMemoryItem[] = [
  { id: 'm1', text: 'First memory', origin: 'user', age: '1d' },
  { id: 'm2', text: 'Second memory', origin: 'learned', age: '2d' },
  { id: 'm3', text: 'Third memory', origin: 'user', age: '3d' },
];

async function mountPanel(
  onForget: (id: string) => Promise<string | undefined>,
  onRemember: (text: string, editingId?: string) => Promise<string | undefined> = async () => undefined,
  initialItems: readonly SocialMemoryItem[] = items,
) {
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      createElement(MemoryPanel, {
        profile: { displayName: 'Rhea' },
        items: initialItems,
        onRemember,
        onForget,
      }),
    );
  });
  return container;
}

async function openRowMenu(container: HTMLElement, index: number) {
  const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Memory actions"]');
  const button = buttons[index];
  expect(button).toBeDefined();
  await act(async () => {
    button!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
    button!.click();
  });
  return button!;
}

async function clickMenuItem(label: string) {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
    el.textContent?.includes(label),
  );
  expect(item).toBeDefined();
  await act(async () => {
    item!.click();
  });
}

it('asks before forgetting and restores focus to the menu button on Cancel and Escape', async () => {
  const onForget = vi.fn(async () => undefined);
  const container = await mountPanel(onForget);

  await openRowMenu(container, 0);
  await clickMenuItem('Forget');
  expect(container.textContent).toContain('Forget this memory?');
  expect(onForget).not.toHaveBeenCalled();

  const cancelButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Cancel',
  );
  expect(cancelButton).toBeDefined();
  expect(document.activeElement).toBe(cancelButton);

  await act(async () => {
    cancelButton!.click();
  });
  expect(container.textContent).not.toContain('Forget this memory?');
  const firstMenu = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Memory actions"]')[0];
  expect(document.activeElement).toBe(firstMenu);

  // Reopen confirmation and press Escape
  await openRowMenu(container, 0);
  await clickMenuItem('Forget');
  const confirmCancel = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Cancel',
  );
  await act(async () => {
    confirmCancel!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.textContent).not.toContain('Forget this memory?');
  expect(document.activeElement).toBe(
    container.querySelectorAll<HTMLButtonElement>('button[aria-label="Memory actions"]')[0],
  );
});

it('sends one forget on double-click, disables other rows while in flight, hides on success and focuses next row', async () => {
  let resolveForget: ((value: string | undefined) => void) | undefined;
  const onForget = vi.fn(
    () =>
      new Promise<string | undefined>((resolve) => {
        resolveForget = resolve;
      }),
  );
  const container = await mountPanel(onForget);

  // Start editing m1 so we also verify forgetting the edited memory clears the composer
  await openRowMenu(container, 0);
  await clickMenuItem('Edit');
  expect(container.textContent).toContain('Editing memory');
  const composer = container.querySelector<HTMLInputElement>('input[aria-label="Tell Rhea something to remember"]');
  expect(composer?.value).toBe('First memory');

  // Open Forget on m1
  await openRowMenu(container, 0);
  await clickMenuItem('Forget');

  const forgetButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Forget',
  );
  expect(forgetButton).toBeDefined();

  // Double-click Forget
  await act(async () => {
    forgetButton!.click();
    forgetButton!.click();
  });
  expect(onForget).toHaveBeenCalledTimes(1);
  expect(onForget).toHaveBeenCalledWith('m1');

  // Escape is ignored while in flight (select the confirmation row's Cancel, not the edit composer's Cancel)
  const cancelButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
    (b) => b.textContent === 'Cancel',
  );
  const cancelInFlight = cancelButtons.at(-1);
  expect(cancelInFlight?.disabled).toBe(true);
  await act(async () => {
    cancelInFlight!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.textContent).toContain('Forget this memory?');

  // Second row's Forget menu item is disabled while m1 is in flight
  await openRowMenu(container, 0); // first remaining menu button is m2 (since m1 is in confirm mode)
  const secondForgetItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
    el.textContent?.includes('Forget'),
  );
  expect(secondForgetItem?.getAttribute('data-disabled')).not.toBeNull();
  // Close the second row's menu before completing forget so Radix focus scope is not trapping focus
  await act(async () => {
    secondForgetItem!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });

  // Complete forget
  await act(async () => {
    resolveForget?.(undefined);
  });

  // Row hides locally right away, composer clears, focus moves to next row (m2)'s menu button
  expect(container.textContent).not.toContain('First memory');
  expect(container.textContent).toContain('Second memory');
  expect(container.textContent).not.toContain('Editing memory');
  expect(composer?.value).toBe('');
  const nextMenu = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Memory actions"]')[0];
  expect(document.activeElement).toBe(nextMenu);
});

it('keeps the row and restores focus to its menu button when forget fails', async () => {
  const onForget = vi.fn(async () => 'Could not forget this memory. Try again.');
  const container = await mountPanel(onForget);

  await openRowMenu(container, 1);
  await clickMenuItem('Forget');
  const forgetButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Forget',
  );
  await act(async () => {
    forgetButton!.click();
  });

  expect(container.textContent).toContain('Second memory');
  expect(container.textContent).toContain('Could not forget this memory. Try again.');
  expect(container.textContent).not.toContain('Forget this memory?');
  const secondMenu = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Memory actions"]')[1];
  expect(document.activeElement).toBe(secondMenu);
});
