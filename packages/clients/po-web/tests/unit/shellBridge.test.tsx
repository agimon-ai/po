// @vitest-environment jsdom
import { isSelfHostShell } from '@agimon-ai/po-web-dashboard';
import { AccountSettings } from '@agimon-ai/po-web-dashboard/views';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { initShellContext, resetShellContext } from '../../src/web/lib/shellContext';

afterEach(() => resetShellContext());

it("hands a Worker page's in-memory bridge to the dashboard, which never reads window.poDesktop", () => {
  expect('poDesktop' in window).toBe(false);
  const signOut = vi.fn(async () => ({ signedIn: false }));
  initShellContext({ platform: 'self-host', cloud: { signOut } as never });
  expect(isSelfHostShell()).toBe(true);
  expect(renderToStaticMarkup(<AccountSettings />)).toContain('data-testid="account-sign-out"');
  resetShellContext();
  expect(isSelfHostShell()).toBe(false);
  expect(renderToStaticMarkup(<AccountSettings />)).not.toContain('account-sign-out');
});
