// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';

import { AccountStart } from '../../src/web/components/AccountJourney';
import { SessionInventoryView, type InventoryRow } from '../../src/web/features/session/SessionInventoryView';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const rows: InventoryRow[] = [
  { id: 'local', host: 'This Mac', remote: 'Your phone', name: 'Local notes' },
  {
    id: 'cloud',
    host: 'Cloud',
    remote: 'Cloud sign-in',
    name: 'Review',
    access: {
      visibility: 'private',
      level: 'own',
      owner: { org: 'one', subject: 'alex', issuer: 'https://example.test' },
      interact: [],
      view: ['one'],
      namedOnly: true,
      crossPersonChat: true,
    },
    readers: [{ subject: 'one', name: 'Ari', email: 'a@example.test' }],
  },
];
it('intersects the audience and host filters without deriving readership from phone access', async () => {
  const el = document.createElement('div');
  const root = createRoot(el);
  await act(async () => root.render(createElement(SessionInventoryView, { rows })));
  const filter = async (index: number, value: string) => {
    const select = el.querySelectorAll('select')[index]!;
    select.value = value;
    await act(async () => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  await filter(1, 'Unknown');
  expect(el.querySelector('article')?.textContent).toContain('Your phone');
  expect(el.querySelectorAll('article')).toHaveLength(1);
  await filter(0, 'Cloud');
  expect(el.textContent).toContain('No sessions match');
  await filter(1, 'Named readers');
  expect(el.querySelector('article')?.textContent).toContain('Review');
  await act(async () => root.unmount());
});
it('requires named owner grants and the Cloud capability before offering review', async () => {
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  const row = rows[1]!;
  const review = vi.fn(() => null);
  for (const patch of [{ level: 'view' as const }, { crossPersonChat: false }, { namedOnly: false }, {}]) {
    await act(async () =>
      root.render(
        createElement(SessionInventoryView, {
          rows: [{ ...row, access: { ...row.access!, ...patch } }],
          review,
          initial: 'cloud',
        }),
      ),
    );
    expect(document.body.textContent).toContain('Ari');
    expect(document.body.textContent?.includes('Review sharing')).toBe(!Object.keys(patch).length);
  }
  await act(async () =>
    Array.from(document.querySelectorAll('button'))
      .find((b) => b.textContent === 'Review sharing')!
      .click(),
  );
  expect(review).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  el.remove();
});
it('continues locally without opening sign-in', async () => {
  const el = document.createElement('div');
  const root = createRoot(el);
  const local = vi.fn(),
    signIn = vi.fn();
  await act(async () => root.render(createElement(AccountStart, { step: 'welcome', local, signIn })));
  const logo = el.querySelector('h1 img');
  expect(logo?.getAttribute('src')).toBe('/icon-512.png');
  expect(logo?.getAttribute('alt')).toBe('');
  await act(async () => el.querySelector('button')!.click());
  expect(local).toHaveBeenCalledOnce();
  expect(signIn).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
