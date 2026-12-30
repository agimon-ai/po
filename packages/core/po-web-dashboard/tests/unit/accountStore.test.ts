import { describe, expect, it, vi } from 'vitest';

import { accountStore, bindAccount, signOutAccount, type PoAccountBridge } from '../../src/web/stores/accountStore';

function bridge(status = { signedIn: true, email: 'mai@example.com' }): PoAccountBridge {
  return {
    status: vi.fn(async () => status),
    signIn: vi.fn(async () => ({ code: 'WDJB-MJHT', url: 'https://po.test/device' })),
    openSignIn: vi.fn(async () => undefined),
    waitForSignIn: vi.fn(async () => status),
    cancelSignIn: vi.fn(async () => undefined),
    signOut: vi.fn(async () => ({ signedIn: false })),
  };
}

describe('account store', () => {
  it('needs no wait without a bridge, waits for the first status with one, and signs out through it', async () => {
    expect(accountStore.state.checked).toBe(true);
    expect(accountStore.state.bridge).toBeUndefined();
    const desktop = bridge();
    const unbind = bindAccount(desktop, () => undefined);
    expect(accountStore.state.checked).toBe(false);
    await vi.waitFor(() => expect(accountStore.state).toMatchObject({ checked: true, status: { signedIn: true } }));
    await signOutAccount();
    expect(accountStore.state.status).toEqual({ signedIn: false });
    unbind();
    expect(accountStore.state.checked).toBe(true);
    expect(accountStore.state.bridge).toBeUndefined();
  });

  it('keeps a late status from a replaced bridge out of the store', async () => {
    let answer!: (status: { signedIn: boolean }) => void;
    const slow = bridge();
    slow.status = () => new Promise((resolve) => (answer = resolve));
    bindAccount(slow);
    const unbind = bindAccount(bridge({ signedIn: false, email: '' }));
    answer({ signedIn: true });
    await vi.waitFor(() => expect(accountStore.state.checked).toBe(true));
    expect(accountStore.state.status.signedIn).toBe(false);
    unbind();
  });

  it('reads the status again when the host says the account changed elsewhere, until unbound', async () => {
    const listeners = new Set<() => void>();
    const desktop = bridge({ signedIn: false, email: '' });
    desktop.onChange = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const unbind = bindAccount(desktop);
    await vi.waitFor(() => expect(accountStore.state.checked).toBe(true));
    expect(accountStore.state.status.signedIn).toBe(false);
    // A sign-in finished from another window or caller: this page never called signIn itself.
    vi.mocked(desktop.status).mockResolvedValue({ signedIn: true, email: 'mai@example.com' });
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(accountStore.state.status.signedIn).toBe(true));
    unbind();
    expect(listeners.size).toBe(0);
  });

  it('keeps the newest status when an older refresh answers last', async () => {
    const answers: ((status: { signedIn: boolean }) => void)[] = [];
    const desktop = bridge();
    desktop.status = () => new Promise((resolve) => answers.push(resolve));
    let changed!: () => void;
    desktop.onChange = (listener) => ((changed = listener), () => undefined);
    const unbind = bindAccount(desktop);
    changed();
    answers[1]!({ signedIn: true });
    answers[0]!({ signedIn: false });
    await vi.waitFor(() => expect(accountStore.state.checked).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(accountStore.state.status.signedIn).toBe(true);
    unbind();
  });
});
