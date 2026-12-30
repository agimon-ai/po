import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ issuer: vi.fn(), local: vi.fn(), cookie: vi.fn() }));
vi.mock('@agimon-ai/po-native-components', () => ({ CtaCard: 'ctaCard' }));
vi.mock('@react-navigation/native', () => ({}));
vi.mock('../src/services/accountClient', () => ({
  selectedIdentityIssuer: fake.issuer,
  loadLocalAccount: fake.local,
  hostedAccount: { cookie: fake.cookie },
}));

import { shouldAskToSignIn } from '../src/app/GrantNotices';
import { SignInAsk } from '../src/components/GrantNotice';

it('asks only a phone that could sign in and has no account', async () => {
  fake.issuer.mockResolvedValue('https://po.example.com');
  fake.local.mockResolvedValueOnce(undefined);
  expect(await shouldAskToSignIn()).toBe(true);
  expect(fake.local).toHaveBeenLastCalledWith('https://po.example.com');
  fake.local.mockResolvedValueOnce({ subject: 'person' });
  expect(await shouldAskToSignIn()).toBe(false);
  // A hosted Po Cloud sign-in has a session cookie and no local account record.
  fake.cookie.mockResolvedValueOnce('better-auth.session_token=x');
  fake.local.mockResolvedValueOnce(undefined);
  expect(await shouldAskToSignIn()).toBe(false);
  expect(fake.cookie).toHaveBeenLastCalledWith('https://po.example.com');
  // A build without an identity home cannot sign in, so it asks nothing.
  fake.issuer.mockRejectedValueOnce(new Error('This build has no identity home configured.'));
  expect(await shouldAskToSignIn()).toBe(false);
});

it('offers Sign in with Po as the one action', () => {
  const onSignIn = vi.fn();
  const card = SignInAsk({ onSignIn }) as ReactElement<{ action: string; artwork: unknown; onAction: () => void }>;
  expect(card.props.action).toBe('Sign in with Po');
  expect(card.props.artwork).toBeTruthy();
  card.props.onAction();
  expect(onSignIn).toHaveBeenCalledOnce();
});
