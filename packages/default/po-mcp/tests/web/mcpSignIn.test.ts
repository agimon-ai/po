import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it, vi } from 'vitest';

import {
  accountDescription,
  removalConfirmation,
  removalDescription,
  useMcpSignIn,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/useMcpSignIn';
import type { McpSessionSignIn } from '../../src/types/webMcp';

const t = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const grant = { environmentId: 'Work', holder: 'device' as const, holderId: 'Studio', generation: 4, revision: 7 };
const fallback = {
  ...grant,
  environmentId: 'Default',
  verifiedIdentity: { issuer: 'https://provider.test', subject: 'Personal' },
};
const preview = { environmentId: 'Work', grant, fallback, confirmation: 'a'.repeat(64) };

// Minimal hook host like mcpNative.test: keep state between explicit renders and dispose stale reads.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  cleanup: undefined as undefined | (() => void),
  key: '',
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = hooks.cursor++;
    if (!(slot in hooks.slots)) hooks.slots[slot] = initial;
    return [
      hooks.slots[slot],
      (value: unknown) => {
        hooks.slots[slot] = typeof value === 'function' ? value(hooks.slots[slot]) : value;
      },
    ];
  },
  useRef(initial: unknown) {
    const slot = hooks.cursor++;
    return (hooks.slots[slot] ??= { current: initial });
  },
  useEffect(effect: () => () => void, deps: unknown[]) {
    const key = JSON.stringify(deps);
    if (key === hooks.key) return;
    hooks.cleanup?.();
    hooks.key = key;
    hooks.cleanup = effect();
  },
}));

describe('MCP session sign-in', () => {
  it('keeps the rail usable but fails closed when the session has no workspace route', async () => {
    const client = {
      session: () => {
        throw new Error('Workspace unavailable');
      },
    };
    const render = () => {
      hooks.cursor = 0;
      return useMcpSignIn(client, 'unrouted', 'tracker', 'needs-auth', t);
    };
    render();
    await Promise.resolve();
    expect(render()).toMatchObject({
      canLogin: false,
      canRemove: false,
      loading: false,
      summary: 'Sign-in details unavailable.',
    });
  });
  it('shows the source, not the holder, as the fallback account and never offers inherited removal', () => {
    expect(accountDescription(preview, t)).toContain('Provider account: Account not verified');
    expect(accountDescription(preview, t)).toContain('Vault device: Studio');
    expect(removalDescription(preview, t)).toContain('Personal (https://provider.test) from Default');
    expect(removalDescription(preview, t)).toContain('does not revoke');
    const inherited = { ...preview, grant: fallback };
    expect(removalConfirmation(inherited)).toBeUndefined();
    expect(removalDescription(inherited, t)).toContain('inherited');
    expect(removalConfirmation({ ...preview, confirmation: undefined })).toBeUndefined();
    expect(removalDescription({ ...preview, fallback: undefined }, t)).toContain('sign in again');
  });
  it.each(['refresh', 'run'] as const)('requires reconciliation after an uncertain %s', (uncertainty) => {
    const uncertain = { ...preview, uncertainty };
    expect(removalConfirmation(uncertain)).toBeUndefined();
    expect(accountDescription(uncertain, t)).toContain(uncertainty === 'run' ? 'may have run' : 'confirm refresh');
  });
  it('only reports a verified account after a successful, certain preview', async () => {
    for (const [id, data, verified] of [
      ['verified', { ...preview, grant: fallback }, true],
      ['missing', preview, false],
      ['uncertain', { ...preview, grant: fallback, uncertainty: 'refresh' }, false],
    ] as const) {
      const client = {
        session: () => ({ sessionSignIn: vi.fn().mockResolvedValue({ ok: true, data }), sessionSignInRemove: vi.fn() }),
      };
      const render = () => {
        hooks.cursor = 0;
        return useMcpSignIn(client, id, 'tracker', 'connected', t);
      };
      expect(render().verified).toBe(false);
      await Promise.resolve();
      expect(render().verified).toBe(verified);
    }
  });
  it('ignores stale session replies, denies observers and never resends an uncertain removal', async () => {
    type Reply = { ok: true; data: McpSessionSignIn };
    let complete!: (reply: Reply) => void;
    const delayed = new Promise<Reply>((resolve) => {
      complete = resolve;
    });
    const sessionSignIn = vi
      .fn()
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValue({ ok: true, data: preview });
    const sessionSignInRemove = vi.fn().mockRejectedValue(new Error('lost reply'));
    const session = vi.fn(() => ({ sessionSignIn, sessionSignInRemove }));
    function render(id: string) {
      hooks.cursor = 0;
      return useMcpSignIn({ session }, id, 'tracker', 'connected', t);
    }
    expect(render('first').summary).toContain('Checking');
    render('observer');
    complete({ ok: true, data: preview });
    await delayed;
    expect(render('observer').canLogin).toBe(false);
    expect(await render('observer').remove()).toBe(false);
    expect(sessionSignInRemove).not.toHaveBeenCalled();
    render('owner');
    await Promise.resolve();
    const view = render('owner');
    expect(view.canRemove).toBe(true);
    expect(sessionSignIn).toHaveBeenLastCalledWith({ query: { server: 'tracker' } });
    await Promise.all([view.remove(), view.remove()]);
    expect(sessionSignInRemove).toHaveBeenCalledExactlyOnceWith({
      body: { server: 'tracker', confirmation: preview.confirmation },
    });
    expect(render('owner').canRemove).toBe(false);
    expect(render('owner').summary).toContain('Could not confirm removal');
    render('owner').reload();
    render('owner');
    await Promise.resolve();
    expect(render('owner').canRemove).toBe(true);
    expect(sessionSignInRemove).toHaveBeenCalledTimes(1);
  });
});
