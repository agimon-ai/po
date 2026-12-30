// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { RelayGrantDialog, RelayGrantOverlay } from '../../src/extensions/(frontend)/_components/RelayGrantDialog';
import { emptyScope } from '../../src/extensions/(frontend)/_lib/relaySelection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const grant = {
  link: 'binding',
  grantEpoch: '3',
  enabled: false,
  reviewRequired: true,
  devices: [],
  review: {
    account: 'alex',
    team: 'acme',
    computer: 'mac',
    workspaces: [
      {
        workspaceId: 'w',
        name: 'Launch',
        sessions: [
          { sessionId: '1', title: 'Pricing' },
          { sessionId: '2', title: 'Release' },
        ],
      },
    ],
  },
};
let root: Root;
async function render(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(node));
}
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
function button(name: string) {
  return [...document.querySelectorAll('button')].find((b) => b.textContent === name)!;
}
async function click(name: string) {
  await act(async () => button(name).click());
}
async function check(index: number) {
  await act(async () => document.querySelectorAll('input')[index].click());
}
it('blocks activation through the production menu event', async () => {
  await render(<RelayGrantOverlay />);
  await act(async () => {
    window.dispatchEvent(new CustomEvent('po:account-relay-open'));
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('reviews exact exclusions and submits only the reviewed session and permissions', async () => {
  const change = vi.fn(async () => ({ status: 'stale' as const }));
  await render(<RelayGrantDialog read={async () => grant} change={change} close={vi.fn()} />);
  await click('Choose workspaces');
  expect(button('Permissions').disabled).toBe(true);
  await check(0);
  await click('Sessions');
  await check(1);
  await click('Permissions');
  expect(button('Review').disabled).toBe(true);
  await check(0);
  await click('Review');
  expect(document.body.textContent).toContain('Excluded: Pricing');
  expect(document.body.textContent).toContain('Po Cloud can read');
  await click('Enable remote access');
  expect(change).toHaveBeenCalledWith({
    action: 'confirm',
    grantEpoch: '3',
    link: 'binding',
    scope: { ...emptyScope, view: true, workspaces: [{ workspaceId: 'w', sessionIds: ['2'] }] },
  });
  expect(document.body.textContent).toContain('Access changed');
});
it.each(['confirmed', 'uncertain'] as const)(
  'waits for a %s stop result before allowing a team change',
  async (status) => {
    const onStopped = vi.fn();
    const active = {
      ...grant,
      enabled: true,
      scope: { ...emptyScope, view: true },
      devices: [{ deviceAdmissionId: 'phone-A' }],
    };
    await render(
      <RelayGrantDialog
        stop
        read={async () => active}
        change={async () => ({ status, grant })}
        close={vi.fn()}
        onStopped={onStopped}
      />,
    );
    expect(document.body.textContent).toContain('phone-A');
    expect(onStopped).not.toHaveBeenCalled();
    await click('Turn off remote access');
    expect(onStopped).toHaveBeenCalledTimes(status === 'confirmed' ? 1 : 0);
    if (status === 'uncertain') expect(document.body.textContent).toContain('Phones may still have access');
  },
);
