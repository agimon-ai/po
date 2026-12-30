import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebAuthn } from '../../../src/services/webauthn';
import { CEREMONY_TTL_MS, STEP_UP_CHALLENGE_TTL_MS, type StoredCredential } from '../../../src/services/webauthnPolicy';

const mock = vi.hoisted(() => ({
  registrationOptions: vi.fn(),
  authenticationOptions: vi.fn(),
  registrationResponse: vi.fn(),
  authenticationResponse: vi.fn(),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: mock.registrationOptions,
  generateAuthenticationOptions: mock.authenticationOptions,
  verifyRegistrationResponse: mock.registrationResponse,
  verifyAuthenticationResponse: mock.authenticationResponse,
}));

const stored: StoredCredential = {
  id: 'stored-1',
  credentialId: 'credential-1',
  publicKey: Buffer.from('public key').toString('base64url'),
  counter: 3,
  transports: ['internal'],
  label: 'Phone',
  createdAt: 1,
  lastUsedAt: 1,
};

function fixture(accountForCaller?: (caller: string) => StoredCredential['account']) {
  let origin: string | undefined = 'https://access.example.com';
  let time = 1000;
  const credentials: StoredCredential[] = [stored];
  const save = vi.fn((credential: StoredCredential) => {
    const index = credentials.findIndex((candidate) => candidate.id === credential.id);
    if (index >= 0) credentials[index] = credential;
    else credentials.push(credential);
  });
  const remove = vi.fn((id: string) => {
    const index = credentials.findIndex((credential) => credential.id === id);
    if (index < 0) return false;
    credentials.splice(index, 1);
    return true;
  });
  const notice = vi.fn();
  const auth = createWebAuthn({
    publicOrigin: () => origin,
    credentials: () => credentials,
    saveCredential: save,
    removeCredential: remove,
    accountForCaller,
    now: () => time,
    onNotice: notice,
  });
  return {
    auth,
    credentials,
    save,
    remove,
    notice,
    setOrigin: (value: string | undefined) => {
      origin = value;
    },
    setTime: (value: number) => {
      time = value;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.registrationOptions.mockResolvedValue({ challenge: 'registration-challenge' });
  mock.authenticationOptions.mockResolvedValue({ challenge: 'authentication-challenge' });
  mock.registrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: { credential: { id: 'new-credential', publicKey: new Uint8Array([1, 2]), counter: 0 } },
  });
  mock.authenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 4 } });
});

describe('WebAuthn ceremonies', () => {
  it('requires a stable public origin and binds registration to the caller', async () => {
    const { auth, setOrigin, save, notice } = fixture();
    setOrigin(undefined);
    expect(auth.support()).toEqual({ supported: false, reason: 'Remote access is not on.' });
    expect(await auth.beginRegistration('one', 'Phone')).toBeUndefined();
    expect(await auth.finishRegistration('missing', 'one', {}, 'Phone')).toMatchObject({ ok: false });
    setOrigin('https://temporary.trycloudflare.com');
    expect(auth.support()).toMatchObject({ supported: false });
    setOrigin('https://access.example.com');
    expect(auth.support()).toEqual({ supported: true, rpId: 'access.example.com' });
    const begun = await auth.beginRegistration('one', 'Phone');
    expect(begun?.options).toEqual({ challenge: 'registration-challenge' });
    expect(mock.registrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'access.example.com',
        userDisplayName: 'Phone',
        excludeCredentials: [{ id: 'credential-1' }],
      }),
    );
    expect(await auth.finishRegistration(begun!.ceremonyId, 'other', {}, 'Phone')).toMatchObject({ ok: false });
    const result = await auth.finishRegistration(begun!.ceremonyId, 'one', {}, 'Phone');
    expect(result).toMatchObject({ ok: true, id: expect.any(String) });
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: 'new-credential',
        publicKey: 'AQI',
        counter: 0,
        transports: [],
        label: 'Phone',
      }),
    );
    expect(notice).toHaveBeenCalledWith('registered a passkey for Phone');
    expect(await auth.finishRegistration(begun!.ceremonyId, 'one', {}, 'Phone')).toMatchObject({ ok: false });
  });

  it('keeps the member from the registration ceremony on the credential and a later verified sign-in', async () => {
    const person = { issuer: 'https://identity.test', subject: 'teammate', org: 'team' };
    let account: StoredCredential['account'] = person;
    const { auth, save } = fixture(() => account);
    const begun = await auth.beginRegistration('paired-device', 'Browser');
    const memberHandle = mock.registrationOptions.mock.lastCall![0].userID;
    expect(memberHandle).toEqual(
      new Uint8Array(
        createHash('sha256')
          .update(JSON.stringify([person.issuer, person.subject, person.org]))
          .digest(),
      ),
    );
    // The original device session can expire during the ceremony. It must not erase the member.
    account = undefined;
    expect(await auth.finishRegistration(begun!.ceremonyId, 'paired-device', {}, 'Browser')).toMatchObject({
      ok: true,
    });
    expect(save.mock.lastCall![0].account).toEqual(person);
    const returning = await auth.beginAuthentication('returning-device');
    expect(
      await auth.finishAuthentication(returning!.ceremonyId, 'returning-device', { id: 'new-credential' }),
    ).toMatchObject({ ok: true, credential: { account: person } });
    const other = fixture(() => ({ ...person, subject: 'somebody-else' }));
    await other.auth.beginRegistration('another-device', 'Browser');
    expect(mock.registrationOptions.mock.lastCall![0].userID).not.toEqual(memberHandle);
  });

  it('handles rejected and expired registration verification', async () => {
    const { auth, setTime } = fixture();
    const first = await auth.beginRegistration('one', 'Phone');
    mock.registrationResponse.mockResolvedValueOnce({ verified: false });
    expect(await auth.finishRegistration(first!.ceremonyId, 'one', {}, 'Phone')).toEqual({
      ok: false,
      error: 'That passkey could not be verified.',
    });
    const second = await auth.beginRegistration('one', 'Phone');
    mock.registrationResponse.mockRejectedValueOnce(new Error('invalid attestation'));
    expect(await auth.finishRegistration(second!.ceremonyId, 'one', {}, 'Phone')).toEqual({
      ok: false,
      error: 'invalid attestation',
    });
    const third = await auth.beginRegistration('one', 'Phone');
    setTime(1000 + CEREMONY_TTL_MS);
    expect(await auth.finishRegistration(third!.ceremonyId, 'one', {}, 'Phone')).toMatchObject({ ok: false });
  });

  it('authenticates a registered passkey and rejects missing or invalid credentials', async () => {
    const { auth, save } = fixture();
    const begun = await auth.beginAuthentication('one');
    expect(begun?.options).toEqual({ challenge: 'authentication-challenge' });
    expect(await auth.finishAuthentication(begun!.ceremonyId, 'other', { id: stored.credentialId })).toMatchObject({
      ok: false,
    });
    expect(await auth.finishAuthentication(begun!.ceremonyId, 'one', {})).toEqual({
      ok: false,
      error: 'That response named no credential.',
    });
    const unknown = await auth.beginAuthentication('one');
    expect(await auth.finishAuthentication(unknown!.ceremonyId, 'one', { id: 'unknown' })).toEqual({
      ok: false,
      error: 'That passkey is not registered here.',
    });
    const valid = await auth.beginAuthentication('one');
    const result = await auth.finishAuthentication(valid!.ceremonyId, 'one', { id: stored.credentialId });
    expect(result).toMatchObject({ ok: true, credential: { id: stored.id, counter: 4, lastUsedAt: 1000 } });
    expect(save).toHaveBeenCalled();
    expect(mock.authenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedOrigin: 'https://access.example.com',
        expectedRPID: 'access.example.com',
      }),
    );
  });

  it.each(['authentication', 'step-up'])('does not restore a passkey revoked during %s verification', async (kind) => {
    const { auth, remove, save, credentials } = fixture();
    const begun =
      kind === 'authentication'
        ? await auth.beginAuthentication('one')
        : await auth.beginStepUp('one', 'session.create');
    const verified = { verified: true, authenticationInfo: { newCounter: 4 } };
    let finish!: (value: typeof verified) => void;
    mock.authenticationResponse.mockReturnValueOnce(
      new Promise<typeof verified>((resolve) => {
        finish = resolve;
      }),
    );
    const result =
      kind === 'authentication'
        ? auth.finishAuthentication(begun!.ceremonyId, 'one', { id: stored.credentialId })
        : auth.finishStepUp(begun!.ceremonyId, 'one', 'session.create', { id: stored.credentialId });
    expect(remove(stored.id)).toBe(true);
    finish(verified);
    expect(await result).toEqual(kind === 'authentication' ? { ok: false, error: expect.any(String) } : false);
    expect(credentials).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([0, 3])('does not overwrite a concurrent verification starting at counter %s', async (counter) => {
    const { auth, save, credentials, remove } = fixture();
    save({ ...stored, counter });
    save.mockClear();
    const first = await auth.beginAuthentication('one');
    const second = await auth.beginAuthentication('two');
    const verified = { verified: true, authenticationInfo: { newCounter: counter === 0 ? 0 : 5 } };
    let finish!: (value: typeof verified) => void;
    mock.authenticationResponse.mockReturnValueOnce(
      new Promise<typeof verified>((resolve) => {
        finish = resolve;
      }),
    );
    const stale = auth.finishAuthentication(first!.ceremonyId, 'one', { id: stored.credentialId });
    mock.authenticationResponse.mockResolvedValueOnce(verified);
    expect(await auth.finishAuthentication(second!.ceremonyId, 'two', { id: stored.credentialId })).toMatchObject({
      ok: true,
    });
    finish({ ...verified, authenticationInfo: { newCounter: counter === 0 ? 0 : 4 } });
    expect(await stale).toMatchObject({ ok: false });
    expect(credentials[0].counter).toBe(verified.authenticationInfo.newCounter);
    expect(save).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not claim a cloned passkey was revoked when persistence fails', async () => {
    const { auth, remove, notice, credentials } = fixture();
    remove.mockReturnValueOnce(false);
    const begun = await auth.beginAuthentication('one');
    mock.authenticationResponse.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 3 } });
    expect(await auth.finishAuthentication(begun!.ceremonyId, 'one', { id: stored.credentialId })).toMatchObject({
      ok: false,
      error: expect.stringContaining('could not be revoked'),
    });
    expect(credentials).toEqual([stored]);
    expect(notice).not.toHaveBeenCalledWith(expect.stringContaining('revoked passkey'));
  });

  it('rejects registration, sign-in and step-up if a credential write fails', async () => {
    const { auth, save, credentials, notice } = fixture();
    save.mockImplementation(() => {
      throw new Error('Passkey could not be saved.');
    });
    const registration = await auth.beginRegistration('one', 'Phone');
    expect(await auth.finishRegistration(registration!.ceremonyId, 'one', {}, 'Phone')).toMatchObject({ ok: false });
    const authentication = await auth.beginAuthentication('one');
    expect(
      await auth.finishAuthentication(authentication!.ceremonyId, 'one', { id: stored.credentialId }),
    ).toMatchObject({ ok: false });
    const stepUp = await auth.beginStepUp('one', 'session.create');
    expect(await auth.finishStepUp(stepUp!.ceremonyId, 'one', 'session.create', { id: stored.credentialId })).toBe(
      false,
    );
    expect(credentials).toEqual([stored]);
    expect(notice).not.toHaveBeenCalled();
  });

  it('rejects failed signatures and revokes a credential when its counter goes backwards', async () => {
    const { auth, remove, notice } = fixture();
    const failed = await auth.beginAuthentication('one');
    mock.authenticationResponse.mockResolvedValueOnce({ verified: false });
    expect(await auth.finishAuthentication(failed!.ceremonyId, 'one', { id: stored.credentialId })).toEqual({
      ok: false,
      error: 'That passkey did not verify.',
    });
    const thrown = await auth.beginAuthentication('one');
    mock.authenticationResponse.mockRejectedValueOnce('bad signature');
    expect(await auth.finishAuthentication(thrown!.ceremonyId, 'one', { id: stored.credentialId })).toEqual({
      ok: false,
      error: 'bad signature',
    });
    const cloned = await auth.beginAuthentication('one');
    mock.authenticationResponse.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 3 } });
    expect(await auth.finishAuthentication(cloned!.ceremonyId, 'one', { id: stored.credentialId })).toMatchObject({
      ok: false,
      error: 'That passkey looks cloned and has been revoked.',
    });
    expect(remove).toHaveBeenCalledWith(stored.id);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('counter went backwards'));
  });

  it('binds step-up challenges to their action, caller, and expiry', async () => {
    const { auth, setTime, setOrigin } = fixture();
    const begun = await auth.beginStepUp('one', 'session.create');
    expect(await auth.finishStepUp(begun!.ceremonyId, 'one', 'provider.login', { id: stored.credentialId })).toBe(
      false,
    );
    expect(await auth.finishStepUp(begun!.ceremonyId, 'other', 'session.create', { id: stored.credentialId })).toBe(
      false,
    );
    expect(await auth.finishStepUp(begun!.ceremonyId, 'one', 'session.create', { id: stored.credentialId })).toBe(true);
    expect(await auth.finishStepUp(begun!.ceremonyId, 'one', 'session.create', { id: stored.credentialId })).toBe(
      false,
    );
    const expired = await auth.beginStepUp('one', 'session.create');
    setTime(1000 + STEP_UP_CHALLENGE_TTL_MS);
    expect(await auth.finishStepUp(expired!.ceremonyId, 'one', 'session.create', { id: stored.credentialId })).toBe(
      false,
    );
    const cleared = await auth.beginStepUp('one', 'session.create');
    auth.clearChallenges();
    expect(await auth.finishStepUp(cleared!.ceremonyId, 'one', 'session.create', { id: stored.credentialId })).toBe(
      false,
    );
    setOrigin(undefined);
    expect(await auth.beginAuthentication('one')).toBeUndefined();
    expect(await auth.beginStepUp('one', 'session.create')).toBeUndefined();
    expect(await auth.finishAuthentication('missing', 'one', {})).toMatchObject({ ok: false });
    expect(await auth.finishStepUp('missing', 'one', 'session.create', {})).toBe(false);
  });
});
