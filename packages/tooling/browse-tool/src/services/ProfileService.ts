import type { Path } from 'effect';

import { type EnvironmentPartitionCrypto, partitionProfilesDirectory } from '../utils/environmentPartition.js';
import { browseLog } from '../utils/logger.js';
import { getDefaultProfileCoordinator, type ProfileCoordinatorService } from './ProfileCoordinator.js';

export interface ProfileFileHandle {
  writeFile(data: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface ProfileFs {
  chmod(path: string, mode: number): Promise<void>;
  lstat(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>;
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<string | undefined>;
  open(path: string, flags: 'wx', mode: number): Promise<ProfileFileHandle>;
  readdir(path: string, options: { withFileTypes: true }): Promise<readonly { name: string; isDirectory(): boolean }[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  realpath(path: string): Promise<string>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { recursive: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
}

export interface ProfileHost {
  readonly fs: ProfileFs;
  homedir(): string;
  readonly crypto?: EnvironmentPartitionCrypto;
}

let boundProfileHost: ProfileHost | undefined;

/** Bind profile filesystem, home directory, and crypto host services. */
export function bindProfileHost(host: ProfileHost): void {
  boundProfileHost = host;
}

export interface BrowserProfile {
  name: string;
  browserType: 'chromium' | 'firefox' | 'webkit';
  viewport?: { width: number; height: number };
  userAgent?: string;
  locale?: string;
  timezone?: string;
  geolocation?: { latitude: number; longitude: number };
  permissions?: string[];
  colorScheme?: 'light' | 'dark' | 'no-preference';
  /** Default window mode when a launch does not say (cloak engine defaults to headed). */
  headless?: boolean;
  /** Cloak engine: derive timezone and locale from the proxy exit IP (needs mmdb-lib). */
  geoip?: boolean;
  createdAt: string;
  updatedAt: string;
  /** When a browser last launched with this profile; absent for profiles never launched since it was recorded. */
  lastUsedAt?: string;
}

export interface ProfileServiceOptions {
  profilesDirectory?: string;
  /** Bound runtimes must never silently discard corrupt authentication state. */
  strictStorage?: boolean;
  /** Stable environment ID used to partition cookies, storageState, and userDataDir. */
  environmentId?: string;
  /** Optional Effect profile coordinator for serialized per-profile operations. */
  coordinator?: ProfileCoordinatorService;
  /** Optional home directory used when `profilesDirectory` is omitted. */
  homeDirectory?: string;
  /** Optional filesystem host for profile persistence. */
  fs?: ProfileFs;
  /** Optional synchronous SHA-256 provider for long environment IDs. */
  crypto?: EnvironmentPartitionCrypto;
}

export interface IProfileService {
  readonly environmentId?: string;
  readonly strictStorage?: boolean;
  getProfilesDir(): string;
  list(): Promise<BrowserProfile[]>;
  get(name: string): Promise<BrowserProfile | null>;
  create(profile: Omit<BrowserProfile, 'createdAt' | 'updatedAt'>): Promise<BrowserProfile>;
  update(
    name: string,
    updates: Partial<Omit<BrowserProfile, 'name' | 'createdAt' | 'updatedAt' | 'lastUsedAt'>>,
  ): Promise<BrowserProfile>;
  delete(name: string): Promise<void>;
  /** Records a launch in `lastUsedAt`, leaving `updatedAt` for settings changes. */
  markUsed?(name: string): Promise<void>;
  saveStorageState(name: string, state: Record<string, unknown>): Promise<void>;
  loadStorageState(name: string): Promise<Record<string, unknown> | null>;
}

const PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export class ProfileService implements IProfileService {
  private readonly profilesDir: string;
  readonly strictStorage: boolean;
  readonly environmentId?: string;
  private readonly coordinator: ProfileCoordinatorService;
  private readonly fs: ProfileFs;

  constructor(
    options: ProfileServiceOptions = {},
    private readonly paths: Pick<Path.Path, 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'>,
  ) {
    const fs = options.fs ?? boundProfileHost?.fs;
    if (!fs) {
      throw new Error('ProfileService requires ProfileFs to be provided or bound from composition.');
    }
    this.fs = fs;
    const defaultProfilesDirectory = () => {
      const home = options.homeDirectory ?? boundProfileHost?.homedir();
      if (!home) {
        throw new Error(
          'ProfileService requires homeDirectory or ProfileHost to be provided when profilesDirectory is omitted.',
        );
      }
      return this.paths.join(home, '.browse-tool', 'profiles');
    };
    const baseDir = this.paths.resolve(options.profilesDirectory ?? defaultProfilesDirectory());
    this.environmentId = options.environmentId;
    this.profilesDir =
      options.environmentId !== undefined
        ? partitionProfilesDirectory(
            baseDir,
            options.environmentId,
            this.paths,
            options.crypto ?? boundProfileHost?.crypto,
          )
        : baseDir;
    this.strictStorage = options.strictStorage ?? false;
    this.coordinator = options.coordinator ?? getDefaultProfileCoordinator();
  }
  getProfilesDir(): string {
    return this.profilesDir;
  }

  private getProfileDir(name: string): string {
    if (!PROFILE_NAME.test(name)) {
      throw new Error('Invalid browser profile name');
    }
    return this.paths.join(this.getProfilesDir(), name);
  }

  private async checkedDirectory(name: string): Promise<string> {
    const directory = this.getProfileDir(name);
    await this.fs.mkdir(this.getProfilesDir(), { recursive: true, mode: 0o700 });
    const root = await this.fs.realpath(this.getProfilesDir());
    if (this.strictStorage) await this.fs.chmod(this.getProfilesDir(), 0o700);
    const directoryStat = await this.fs.lstat(directory).catch((error: { readonly code?: string }) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (directoryStat) {
      if (directoryStat.isSymbolicLink()) throw new Error('Unsafe browser profile directory');
      if (this.strictStorage) await this.fs.chmod(directory, 0o700);
      const resolved = await this.fs.realpath(directory);
      const inside = this.paths.relative(root, resolved);
      if (
        this.paths.isAbsolute(inside) ||
        inside === '..' ||
        inside.startsWith(`..${this.paths.sep}`) ||
        inside === ''
      ) {
        throw new Error('Browser profile escapes its storage root');
      }
    }
    return directory;
  }

  private async checkedFile(name: string, file: string): Promise<string> {
    const directory = await this.checkedDirectory(name);
    const target = this.paths.join(directory, file);
    try {
      const stat = await this.fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe browser profile file');
      if (this.strictStorage) await this.fs.chmod(target, 0o600);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    return target;
  }

  async list(): Promise<BrowserProfile[]> {
    await this.fs.mkdir(this.getProfilesDir(), { recursive: true, mode: 0o700 });
    const entries = await this.fs.readdir(this.getProfilesDir(), { withFileTypes: true });
    const profiles: BrowserProfile[] = [];
    for (const entry of entries) {
      // The storage root may also contain unrelated directories, such as .cache.
      if (entry.isDirectory() && PROFILE_NAME.test(entry.name)) {
        const profile = await this.get(entry.name);
        if (profile) profiles.push(profile);
      }
    }
    return profiles;
  }

  private withProfileLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
    this.getProfileDir(name);
    return this.coordinator.withPromise(
      {
        profilesDir: this.getProfilesDir(),
        name,
        environmentId: this.environmentId,
      },
      operation,
    );
  }

  private async readProfileUnlocked(name: string): Promise<BrowserProfile | null> {
    const file = await this.checkedFile(name, 'profile.json');
    try {
      return JSON.parse(await this.fs.readFile(file, 'utf8')) as BrowserProfile;
    } catch (error) {
      if ((error as { readonly code?: string }).code === 'ENOENT') return null;
      throw error;
    }
  }

  async get(name: string): Promise<BrowserProfile | null> {
    return this.withProfileLock(name, () => this.readProfileUnlocked(name));
  }

  async create(profile: Omit<BrowserProfile, 'createdAt' | 'updatedAt'>): Promise<BrowserProfile> {
    return this.withProfileLock(profile.name, async () => {
      if (await this.readProfileUnlocked(profile.name)) throw new Error(`Profile "${profile.name}" already exists`);
      await this.fs.mkdir(await this.checkedDirectory(profile.name), { recursive: true, mode: 0o700 });
      const now = new Date().toISOString();
      const fullProfile = { ...profile, createdAt: now, updatedAt: now };
      await this.fs.writeFile(
        await this.checkedFile(profile.name, 'profile.json'),
        JSON.stringify(fullProfile, null, 2),
        {
          mode: 0o600,
        },
      );
      return fullProfile;
    });
  }

  async update(
    name: string,
    updates: Partial<Omit<BrowserProfile, 'name' | 'createdAt' | 'updatedAt'>>,
  ): Promise<BrowserProfile> {
    return this.withProfileLock(name, async () => {
      const existing = await this.readProfileUnlocked(name);
      if (!existing) throw new Error(`Profile "${name}" not found`);
      const updated = {
        ...existing,
        ...updates,
        name: existing.name,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      };
      await this.fs.writeFile(await this.checkedFile(name, 'profile.json'), JSON.stringify(updated, null, 2), {
        mode: 0o600,
      });
      return updated;
    });
  }

  async markUsed(name: string): Promise<void> {
    return this.withProfileLock(name, async () => {
      const existing = await this.readProfileUnlocked(name);
      if (!existing) throw new Error(`Profile "${name}" not found`);
      const used = { ...existing, lastUsedAt: new Date().toISOString() };
      await this.fs.writeFile(await this.checkedFile(name, 'profile.json'), JSON.stringify(used, null, 2), {
        mode: 0o600,
      });
    });
  }

  async delete(name: string): Promise<void> {
    return this.withProfileLock(name, async () => {
      if (!(await this.readProfileUnlocked(name))) throw new Error(`Profile "${name}" not found`);
      await this.fs.rm(await this.checkedDirectory(name), { recursive: true });
    });
  }

  async saveStorageState(name: string, state: Record<string, unknown>): Promise<void> {
    return this.withProfileLock(name, async () => {
      if (!(await this.readProfileUnlocked(name))) throw new Error(`Profile "${name}" not found`);
      const target = await this.checkedFile(name, 'storage-state.json');
      const temporary = `${target}.${globalThis.crypto.randomUUID()}.tmp`;
      const handle = await this.fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(state, null, 2));
        await handle.sync();
      } catch (error) {
        await handle.close();
        await this.fs.unlink(temporary);
        throw error;
      }
      await handle.close();
      try {
        await this.fs.rename(temporary, target);
      } catch (error) {
        await this.fs.unlink(temporary);
        throw error;
      }
    });
  }

  async loadStorageState(name: string): Promise<Record<string, unknown> | null> {
    return this.withProfileLock(name, async () => {
      const file = await this.checkedFile(name, 'storage-state.json');
      const content = await this.fs.readFile(file, 'utf8').catch((error: { readonly code?: string }) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (content === null) return null;
      try {
        return JSON.parse(content) as Record<string, unknown>;
      } catch {
        if (this.strictStorage) throw new Error('Browser profile state is invalid');
        // Standalone compatibility: quarantine corrupt state, never print its contents.
        await this.fs.rename(file, `${file}.corrupt-${Date.now()}`);
        browseLog.warn('[ProfileService] Corrupt browser profile state was quarantined');
        return null;
      }
    });
  }
}
