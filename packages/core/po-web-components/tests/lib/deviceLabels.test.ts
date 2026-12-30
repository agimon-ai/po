import { expect, it } from 'vitest';

import { deviceCategories, remoteSessionLabel } from '../../src/lib/deviceLabels';

it('distinguishes issuer trust, naming, durable phone keys and session cookies', () => {
  const { account, names, phones, sessions } = deviceCategories('https://home.example');
  expect(account.title).toBe('Account trusted devices (https://home.example)');
  expect(account.impact).toContain('only. Host pairings and remote sessions stay active');
  expect(names.impact).toContain('display and voice routing only. Renaming never changes access');
  expect(phones.impact).toContain('key and ends every session using it over tunnel or relay');
  expect(phones.impact).toContain('Browsers, other phones and account trust stay unchanged');
  expect(sessions.impact).toContain('only its cookie. Other sessions, phone keys and passkeys stay active');
});

it('labels only authoritative trust kinds, including legacy and unknown sessions', () => {
  expect(
    ['device-key', 'passkey', 'pairing', 'pairing-enrollment', 'unknown', undefined].map((kind) =>
      remoteSessionLabel(kind),
    ),
  ).toEqual(['Phone key', 'Passkey', 'Pairing code', 'Phone enrollment', 'Remote session', 'Remote session']);
});
