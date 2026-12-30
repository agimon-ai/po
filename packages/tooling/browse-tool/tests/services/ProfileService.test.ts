import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeProfileHost } from '../../src/container/index.js';
import { makeProfileCoordinator } from '../../src/services/ProfileCoordinator.js';
import { bindProfileHost, type BrowserProfile, ProfileService } from '../../src/services/ProfileService';

bindProfileHost(nodeProfileHost());
describe('ProfileService', () => {
  let service: ProfileService;
  let testProfilesDir: string;

  beforeEach(async () => {
    testProfilesDir = join(tmpdir(), `browse-tool-test-${Date.now()}`);
    await mkdir(testProfilesDir, { recursive: true });

    service = new ProfileService({}, path);
    vi.spyOn(service, 'getProfilesDir').mockReturnValue(testProfilesDir);
  });

  afterEach(async () => {
    if (existsSync(testProfilesDir)) {
      await rm(testProfilesDir, { recursive: true });
    }
    vi.restoreAllMocks();
  });

  describe('list', () => {
    it('should return empty array when no profiles exist', async () => {
      const profiles = await service.list();
      expect(profiles).toEqual([]);
    });

    it('ignores unrelated directories with invalid profile names', async () => {
      await service.create({ name: 'valid-profile', browserType: 'chromium' });
      await mkdir(join(testProfilesDir, '.cache'));
      await mkdir(join(testProfilesDir, 'invalid name'));

      const profiles = await service.list();

      expect(profiles.map((profile) => profile.name)).toEqual(['valid-profile']);
      await expect(service.get('.cache')).rejects.toThrow('Invalid browser profile name');
    });

    it('lists and reads a profile that still carries a lock file from an older build', async () => {
      await service.create({ name: 'locked-profile', browserType: 'chromium' });
      await writeFile(
        join(testProfilesDir, 'locked-profile', '.browse-runtime.lock'),
        JSON.stringify({ pid: process.pid }),
      );

      expect((await service.list()).map((profile) => profile.name)).toEqual(['locked-profile']);
      expect((await service.get('locked-profile'))?.name).toBe('locked-profile');
      await service.delete('locked-profile');
      expect(await service.get('locked-profile')).toBeNull();
    });

    it('still rejects corrupt profiles with valid names', async () => {
      const directory = join(testProfilesDir, 'corrupt-profile');
      await mkdir(directory);
      await writeFile(join(directory, 'profile.json'), 'not JSON');

      await expect(service.list()).rejects.toThrow(SyntaxError);
    });

    it('should return all profiles', async () => {
      await service.create({ name: 'profile1', browserType: 'chromium' });
      await service.create({ name: 'profile2', browserType: 'firefox' });

      const profiles = await service.list();

      expect(profiles).toHaveLength(2);
      expect(profiles.map((p) => p.name).sort()).toEqual(['profile1', 'profile2']);
    });
  });

  describe('get', () => {
    it('should return null for non-existent profile', async () => {
      const profile = await service.get('non-existent');
      expect(profile).toBeNull();
    });

    it('should return profile when it exists', async () => {
      await service.create({ name: 'test-profile', browserType: 'chromium' });

      const profile = await service.get('test-profile');

      expect(profile).not.toBeNull();
      expect(profile?.name).toBe('test-profile');
      expect(profile?.browserType).toBe('chromium');
    });
  });

  describe('create', () => {
    it('should create profile with all fields', async () => {
      const profileData: Omit<BrowserProfile, 'createdAt' | 'updatedAt'> = {
        name: 'full-profile',
        browserType: 'chromium',
        viewport: { width: 1920, height: 1080 },
        userAgent: 'custom-agent',
        locale: 'en-US',
        timezone: 'America/New_York',
        colorScheme: 'dark',
      };

      const profile = await service.create(profileData);

      expect(profile.name).toBe('full-profile');
      expect(profile.browserType).toBe('chromium');
      expect(profile.viewport).toEqual({ width: 1920, height: 1080 });
      expect(profile.createdAt).toBeDefined();
      expect(profile.updatedAt).toBeDefined();
    });

    it('should throw error when profile already exists', async () => {
      await service.create({ name: 'duplicate', browserType: 'chromium' });

      await expect(service.create({ name: 'duplicate', browserType: 'firefox' })).rejects.toThrow(
        'Profile "duplicate" already exists',
      );
    });
  });

  describe('update', () => {
    it('should update profile fields', async () => {
      await service.create({ name: 'update-test', browserType: 'chromium' });

      const updated = await service.update('update-test', {
        browserType: 'firefox',
        viewport: { width: 1280, height: 720 },
      });

      expect(updated.browserType).toBe('firefox');
      expect(updated.viewport).toEqual({ width: 1280, height: 720 });
      expect(updated.name).toBe('update-test');
    });

    it('should throw error for non-existent profile', async () => {
      await expect(service.update('non-existent', { browserType: 'firefox' })).rejects.toThrow(
        'Profile "non-existent" not found',
      );
    });
  });

  describe('markUsed', () => {
    it('records lastUsedAt without touching updatedAt', async () => {
      const created = await service.create({ name: 'used', browserType: 'chromium' });

      await service.markUsed('used');

      const used = await service.get('used');
      expect(used?.updatedAt).toBe(created.updatedAt);
      expect(Date.parse(used?.lastUsedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(created.updatedAt));
    });
  });

  describe('delete', () => {
    it('should delete existing profile', async () => {
      await service.create({ name: 'to-delete', browserType: 'chromium' });

      await service.delete('to-delete');

      const profile = await service.get('to-delete');
      expect(profile).toBeNull();
    });

    it('should throw error for non-existent profile', async () => {
      await expect(service.delete('non-existent')).rejects.toThrow('Profile "non-existent" not found');
    });
  });

  describe('saveStorageState', () => {
    it('should save storage state for existing profile', async () => {
      await service.create({ name: 'storage-test', browserType: 'chromium' });
      const state = { cookies: [{ name: 'session', value: 'abc123' }] };

      await service.saveStorageState('storage-test', state);

      const loaded = await service.loadStorageState('storage-test');
      expect(loaded).toEqual(state);
    });

    it('should throw error for non-existent profile', async () => {
      await expect(service.saveStorageState('non-existent', {})).rejects.toThrow('Profile "non-existent" not found');
    });
  });

  describe('loadStorageState', () => {
    it('should return null when no storage state exists', async () => {
      await service.create({ name: 'no-state', browserType: 'chromium' });

      const state = await service.loadStorageState('no-state');

      expect(state).toBeNull();
    });

    it('should quarantine a corrupt storage state instead of failing every launch', async () => {
      await service.create({ name: 'corrupt', browserType: 'chromium' });
      const storagePath = join(testProfilesDir, 'corrupt', 'storage-state.json');
      await writeFile(storagePath, '{"cookies": [');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const state = await service.loadStorageState('corrupt');

      expect(state).toBeNull();
      expect(existsSync(storagePath)).toBe(false);
      const quarantined = (await readdir(join(testProfilesDir, 'corrupt'))).filter((name) =>
        name.startsWith('storage-state.json.corrupt-'),
      );
      expect(quarantined).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    });
  });

  describe('coordination and isolation', () => {
    it('serializes concurrent creates for the same profile across instances', async () => {
      const coordinator = await Effect.runPromise(makeProfileCoordinator());
      const first = new ProfileService({ profilesDirectory: testProfilesDir, coordinator }, path);
      const second = new ProfileService({ profilesDirectory: testProfilesDir, coordinator }, path);

      const attempts = Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? first : second).create({ name: 'shared', browserType: 'chromium' }),
      );
      const settled = await Promise.allSettled(attempts);
      const fulfilled = settled.filter((result) => result.status === 'fulfilled');
      const rejected = settled.filter((result) => result.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(11);
      for (const failure of rejected) {
        expect(failure.reason).toBeInstanceOf(Error);
        expect((failure.reason as Error).message).toContain('already exists');
      }

      const snap = await Effect.runPromise(coordinator.snapshot);
      expect(snap.activeKeys).toBe(0);
      expect(snap.totalPending).toBe(0);
    });

    it('serializes concurrent update and markUsed without losing fields', async () => {
      const coordinator = await Effect.runPromise(makeProfileCoordinator());
      const svc = new ProfileService({ profilesDirectory: testProfilesDir, coordinator }, path);
      await svc.create({ name: 'race', browserType: 'chromium' });

      await Promise.all([
        svc.update('race', { locale: 'en-AU' }),
        svc.markUsed('race'),
        svc.update('race', { timezone: 'Australia/Sydney' }),
        svc.saveStorageState('race', { cookies: [{ name: 'sid', value: 'v1' }] }),
      ]);

      const profile = await svc.get('race');
      expect(profile?.locale).toBe('en-AU');
      expect(profile?.timezone).toBe('Australia/Sydney');
      expect(profile?.lastUsedAt).toBeDefined();
      expect(await svc.loadStorageState('race')).toEqual({ cookies: [{ name: 'sid', value: 'v1' }] });

      const snap = await Effect.runPromise(coordinator.snapshot);
      expect(snap.activeKeys).toBe(0);
    });

    it('isolates profiles with identical names across distinct environmentIds', async () => {
      const coordinator = await Effect.runPromise(makeProfileCoordinator());
      const envA = new ProfileService(
        { profilesDirectory: testProfilesDir, environmentId: 'env-a', coordinator },
        path,
      );
      const envB = new ProfileService(
        { profilesDirectory: testProfilesDir, environmentId: 'env-b', coordinator },
        path,
      );

      await Promise.all([
        envA.create({ name: 'default', browserType: 'chromium', locale: 'en-US' }),
        envB.create({ name: 'default', browserType: 'firefox', locale: 'ja-JP' }),
      ]);

      await Promise.all([
        envA.saveStorageState('default', { env: 'a' }),
        envB.saveStorageState('default', { env: 'b' }),
      ]);

      expect((await envA.get('default'))?.browserType).toBe('chromium');
      expect((await envB.get('default'))?.browserType).toBe('firefox');
      expect(await envA.loadStorageState('default')).toEqual({ env: 'a' });
      expect(await envB.loadStorageState('default')).toEqual({ env: 'b' });
      expect((await Effect.runPromise(coordinator.snapshot)).activeKeys).toBe(0);
    });
  });
});
