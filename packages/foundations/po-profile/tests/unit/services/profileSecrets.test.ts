import type { ProfileIntegrationBinding, ProfileSecretReference } from '@agimon-ai/po-config/profiles';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_SECRETS_SERVICE } from '../../../src/constants/profileSecrets';
import type { ProfileProviderFactory } from '../../../src/services/profileRuntime/type';
import { createProfileSecrets, PROFILE_SECRETS_CONTRACT } from '../../../src/services/profileSecrets';

const SECRET = 'synthetic-env-secret-canary';
const UNAVAILABLE = 'Profile secrets are unavailable';

const binding: ProfileIntegrationBinding = {
  provider: 'unsendbox',
  organizationId: 'org-a',
  mailboxId: 'mailbox-a',
  credentialRef: 'local-auth',
  secrets: {
    API_KEY: { credentialId: 'api', field: 'key', purposes: ['env'], allowedOrigins: [] },
    TOKEN: { credentialId: 'token', field: 'value', purposes: ['env', 'proxy'], allowedOrigins: [] },
    PASSWORD: {
      credentialId: 'login',
      field: 'password',
      purposes: ['browser'],
      allowedOrigins: ['https://example.test'],
    },
  },
};

const resolveSecret = vi.fn(
  async (reference: ProfileSecretReference, _signal: AbortSignal) => `${SECRET}-${reference.field}`,
);
const dispose = vi.fn(async () => {});
const factory = vi.fn<ProfileProviderFactory>(async () => ({ resolveSecret, dispose }));
const readBinding = vi.fn(async (): Promise<ProfileIntegrationBinding | undefined> => binding);

function service() {
  const secrets = createProfileSecrets({ readBinding });
  secrets.registerProvider('unsendbox', factory);
  return secrets;
}

const request = { cwd: '/repo', profile: 'receiptnote-us-smb' };

describe('profile secrets service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves env-purpose aliases through a fresh provider connection and disposes it', async () => {
    // Arrange
    const secrets = service();

    // Act
    const values = await secrets.resolveEnv({ ...request, names: ['API_KEY', 'TOKEN'], homeDirectory: '/home/a' });

    // Assert
    expect(values).toEqual({ API_KEY: `${SECRET}-key`, TOKEN: `${SECRET}-value` });
    expect(readBinding).toHaveBeenCalledWith('/repo', 'receiptnote-us-smb', '/home/a');
    expect(factory).toHaveBeenCalledWith(binding, expect.objectContaining({ profileName: 'receiptnote-us-smb' }));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(resolveSecret.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  });

  it('returns nothing without reading the catalog when no names are requested', async () => {
    // Arrange
    const secrets = service();

    // Act
    const values = await secrets.resolveEnv({ ...request, names: [] });

    // Assert
    expect(values).toEqual({});
    expect(readBinding).not.toHaveBeenCalled();
  });

  it.each([
    ['a browser-only alias', ['PASSWORD']],
    ['an undeclared alias', ['MISSING']],
    ['an inherited property name', ['toString']],
    ['a duplicate alias', ['API_KEY', 'API_KEY']],
  ])('refuses %s before connecting to the provider', async (_case, names) => {
    // Arrange
    const secrets = service();

    // Act
    const result = secrets.resolveEnv({ ...request, names });

    // Assert
    await expect(result).rejects.toThrow(UNAVAILABLE);
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([
    ['the profile has no integration', () => readBinding.mockResolvedValueOnce(undefined)],
    ['the catalog cannot be read', () => readBinding.mockRejectedValueOnce(new Error(SECRET))],
    ['no provider is registered', () => readBinding.mockResolvedValueOnce({ ...binding, provider: 'other' })],
  ])('fails generically when %s', async (_case, arrange) => {
    // Arrange
    const secrets = service();
    arrange();

    // Act
    const result = secrets.resolveEnv({ ...request, names: ['API_KEY'] });

    // Assert
    await expect(result).rejects.toThrow(UNAVAILABLE);
    await expect(result).rejects.not.toThrow(SECRET);
  });

  it.each([
    ['provider resolution fails', () => resolveSecret.mockRejectedValueOnce(new Error(SECRET))],
    ['the provider returns an empty value', () => resolveSecret.mockResolvedValueOnce('')],
    ['disposal fails', () => dispose.mockRejectedValueOnce(new Error(SECRET))],
  ])('discards values and disposes once when %s', async (_case, arrange) => {
    // Arrange
    const secrets = service();
    arrange();

    // Act
    const result = secrets.resolveEnv({ ...request, names: ['API_KEY'] });

    // Assert
    await expect(result).rejects.toThrow(UNAVAILABLE);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('fails when the caller aborts before resolution completes', async () => {
    // Arrange
    const secrets = service();
    const controller = new AbortController();
    resolveSecret.mockImplementationOnce(async () => {
      controller.abort();
      return SECRET;
    });

    // Act
    const result = secrets.resolveEnv({ ...request, names: ['API_KEY'], signal: controller.signal });

    // Assert
    await expect(result).rejects.toThrow(UNAVAILABLE);
  });

  it('does not connect when cancelled while awaiting an async binding', async () => {
    const controller = new AbortController();
    const secrets = service();
    let release!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    readBinding.mockImplementationOnce(async () => {
      await pendingRead;
      return binding;
    });
    const result = secrets.resolveEnv({ ...request, names: ['API_KEY'], signal: controller.signal });
    const assertion = expect(result).rejects.toThrow(UNAVAILABLE);
    controller.abort();
    release();
    await assertion;
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects duplicate provider registration and unregisters only its own factory', async () => {
    // Arrange
    const secrets = createProfileSecrets({ readBinding });
    const unregister = secrets.registerProvider('unsendbox', factory);

    // Act
    const duplicate = () => secrets.registerProvider('unsendbox', factory);
    unregister();
    const replacement = secrets.registerProvider('unsendbox', async (...args: Parameters<ProfileProviderFactory>) =>
      factory(...args),
    );
    unregister();

    // Assert
    expect(duplicate).toThrow('already registered');
    await expect(secrets.resolveEnv({ ...request, names: ['API_KEY'] })).resolves.toHaveProperty('API_KEY');
    replacement();
    await expect(secrets.resolveEnv({ ...request, names: ['API_KEY'] })).rejects.toThrow(UNAVAILABLE);
  });

  it('publishes a host contract that resolves its source and leaves with its binding', async () => {
    // Arrange
    const scope = await PoServerScope.open('host');
    const source = createProfileSecrets({ readBinding });
    const release = await scope.bind(PROFILE_SECRETS_CONTRACT, source);

    // Act
    const published = scope.resolve(PROFILE_SECRETS_CONTRACT);
    const unregister = published!.registerProvider('unsendbox', factory);
    const values = await published!.resolveEnv({ ...request, names: ['API_KEY'] });
    unregister();
    await release();

    // Assert
    expect(PROFILE_SECRETS_CONTRACT.name).toBe(PROFILE_SECRETS_SERVICE);
    expect(scope.resolve(PROFILE_SECRETS_CONTRACT)).toBeUndefined();
    expect(values).toEqual({ API_KEY: `${SECRET}-key` });
    await scope.dispose();
  });
});
