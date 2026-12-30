import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { PoHostProcessService } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';
import { createSerialRunner, getOrThrow } from '@agimon-ai/po-core/platform';
import type { HubTrustState } from '@agimon-ai/po-federation';

import { TRUSTED_DEVICE_LIMIT } from '../../constants/remote';
import type { TrustedDeviceRecord } from '../../types/remote';
import type { RemoteAccessSettings } from '../../types/remoteContract';
import {
  DEFAULT_REMOTE_SETTINGS,
  parseRemoteAccessSettings,
  serializeRemoteAccessSettings,
  type ParsedRemoteSettings,
} from '../remoteAccessSettings';
import type { StoredCredential } from '../webauthnPolicy';
import {
  HUB_TRUST_FILE,
  nativePushEnrollmentRemoved,
  parseHubTrust,
  CREDENTIALS_FILE,
  defaultRemoteStateDir,
  DIRECTORY_MODE,
  FILE_MODE,
  isLooseMode,
  parseCredentialsFile,
  parseSettingsFile,
  parseTrustedDevicesFile,
  serializeStateFile,
  SETTINGS_FILE,
  TRUSTED_DEVICES_FILE,
  type RemoteAccessStoreOptions,
} from './remoteAccessRecords';

export type { RemoteAccessStoreOptions } from './remoteAccessRecords';
export { createHubDeviceTrust, createHubQrEnrollment } from '../hubDeviceTrust';
export type { HubDeviceTrustPorts } from '../hubDeviceTrust';
export { defaultRemoteStateDir, federationAuthority } from './remoteAccessRecords';

/** One queue per state file, so concurrent writes in this process never interleave. */
const stateWrites = createSerialRunner();

/** The async twin of `RemoteAccessStore`: reads stay in memory, every write resolves once it is on disk. */
export interface RemoteAccessStoreAsync {
  readonly directory: string;
  settings(): RemoteAccessSettings;
  /** Re-parse the current file without losing corrections, for fail-closed automatic restore. */
  settingsForRestore(): Promise<ParsedRemoteSettings | undefined>;
  save(settings: RemoteAccessSettings): Promise<void>;
  /** Registered passkeys. Public keys only. */
  credentials(): readonly StoredCredential[];
  /** Rejects on persistence failure. Failed writes leave the record unchanged. */
  saveCredential(credential: StoredCredential): Promise<void>;
  /** False if absent or persistence failed. Failed writes leave the record unchanged. */
  removeCredential(id: string): Promise<boolean>;
  /** Registered native devices and private push routing metadata, at most `TRUSTED_DEVICE_LIMIT`. */
  trustedDevices(): readonly TrustedDeviceRecord[];
  cloudLaunch?: {
    read(): { linked: boolean; enabled: boolean };
    save(enabled: boolean): Promise<boolean>;
  };
  hubTrust: { read(): HubTrustState; save(state: HubTrustState): Promise<boolean> };
  /** Adds or replaces one record by id. False on persistence failure or when a new record would exceed the limit. */
  saveTrustedDevice(record: TrustedDeviceRecord): Promise<boolean>;
  /** False if absent or persistence failed. Failed writes leave the record unchanged. */
  removeTrustedDevice(id: string): Promise<boolean>;
}

/**
 * Settings and passkeys on disk. Sessions deliberately not.
 *
 * A session is revoked when remote access is switched off, and a hub restart is
 * a switch-off, so persisting one would buy nothing while creating a bearer
 * secret worth stealing. A passkey is the opposite: surviving is its whole
 * point, and what is stored is a public key. Credential saves reject on failure;
 * other failed writes are reported without throwing, as in the sync store.
 */
export async function createRemoteAccessStoreAsync(
  fs: FileSystem,
  options: RemoteAccessStoreOptions,
  context: Context,
): Promise<RemoteAccessStoreAsync> {
  const { path } = options;
  const directory =
    options.stateDir ??
    (() => {
      if (options.homeDirectory === undefined) {
        throw new Error('Remote access store requires stateDir or homeDirectory.');
      }
      return defaultRemoteStateDir(path, options.homeDirectory, options.environment);
    })();
  const notice = options.onNotice ?? ((): void => {});
  const settingsPath = path.join(directory, SETTINGS_FILE);
  const credentialsPath = path.join(directory, CREDENTIALS_FILE);
  const trustedDevicesPath = path.join(directory, TRUSTED_DEVICES_FILE);
  const hubTrustPath = path.join(directory, HUB_TRUST_FILE);

  const readOptionalFileMode = async (
    filePath: string,
    hostProcess?: Pick<PoHostProcessService, 'fileMode'>,
  ): Promise<number | undefined> => {
    if (!hostProcess?.fileMode) return undefined;
    try {
      return await hostProcess.fileMode(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };

  const readState = async (filePath: string): Promise<string | undefined> => {
    const raw = await fs.readTextFile(filePath, context);
    // No file is the normal first run, so this is not worth a notice.
    if (!raw.ok) return undefined;
    // Repairs a state file another account can read: a file restored from a backup,
    // copied with a permissive umask, or checked out of somewhere it should not have been.
    try {
      const mode = await readOptionalFileMode(filePath, options.hostProcess);
      if (mode !== undefined && isLooseMode(mode)) {
        if (options.hostProcess?.setFileMode) {
          await options.hostProcess.setFileMode(filePath, FILE_MODE);
        } else if (fs.setMode !== undefined) {
          getOrThrow(await fs.setMode(filePath, FILE_MODE, context));
        }
        notice(`tightened permissions on ${filePath}`);
      }
    } catch (error) {
      // The file vanished or is unreadable between the read and the check; the read above already won.
      notice(`could not check permissions on ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return raw.value;
  };

  const settingsRaw = await readState(settingsPath);
  let current: RemoteAccessSettings =
    settingsRaw === undefined ? DEFAULT_REMOTE_SETTINGS : parseSettingsFile(settingsRaw, settingsPath, notice);
  const credentialsRaw = await readState(credentialsPath);
  let registered = credentialsRaw === undefined ? [] : parseCredentialsFile(credentialsRaw, credentialsPath, notice);
  const devicesRaw = await readState(trustedDevicesPath);
  let trusted = devicesRaw === undefined ? [] : parseTrustedDevicesFile(devicesRaw, trustedDevicesPath, notice);

  let hubTrust = parseHubTrust(await readState(hubTrustPath), notice);

  // Keep the host decision separate from tunnel settings and trust snapshots. Never carry
  // permission over to another account, organization or enrollment of the same machine.
  const launchPath = path.join(directory, 'cloud-launch.json');
  let launchRecord = await readState(launchPath);
  const enrollment = () => {
    const { owner, ownerNetworkId, hostId, enrollmentGeneration } = hubTrust;
    return owner && ownerNetworkId && hostId
      ? [owner.issuer, owner.subject, ownerNetworkId, hostId, enrollmentGeneration ?? 1]
      : undefined;
  };
  const writeJson = async (target: string, body: unknown): Promise<boolean> => {
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      if (!getOrThrow(await fs.exists(directory, context))) {
        getOrThrow(await fs.createDir(directory, { recursive: true }, context));
        if (fs.setMode !== undefined) getOrThrow(await fs.setMode(directory, DIRECTORY_MODE, context));
      }
      // Commit only after tightening permissions, including settings.
      getOrThrow(await fs.writeFile(temporary, serializeStateFile(body), context));
      if (fs.setMode !== undefined) getOrThrow(await fs.setMode(temporary, FILE_MODE, context));
      getOrThrow(await fs.renameFile(temporary, target, context));
      return true;
    } catch (error) {
      notice(`${target} could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      await fs.remove(temporary, { force: true }, context);
      return false;
    }
  };

  return {
    directory,
    cloudLaunch: {
      read() {
        const scope = enrollment();
        return { linked: !!scope, enabled: !!scope && launchRecord === serializeStateFile(scope) };
      },
      save(enabled) {
        const scope = enrollment();
        return stateWrites.forKey(launchPath)(async () => {
          if (enabled && (!scope || JSON.stringify(scope) !== JSON.stringify(enrollment()))) return false;
          const next = enabled ? scope : null;
          if (!(await writeJson(launchPath, next))) return false;
          launchRecord = serializeStateFile(next);
          return true;
        });
      },
    },
    hubTrust: {
      read: () => structuredClone(hubTrust),
      save: (state) =>
        stateWrites.forKey(hubTrustPath)(async () => {
          if (!(await writeJson(hubTrustPath, state))) return false;
          hubTrust = structuredClone(state);
          return stateWrites.forKey(trustedDevicesPath)(async () => {
            const next = trusted.map((record) => {
              let held = record;
              if (record.nativePush && nativePushEnrollmentRemoved(record, state)) {
                const { nativePush: _push, nativePushEnrollment: _binding, ...base } = held;
                held = base;
              }
              if (
                record.liveActivity &&
                nativePushEnrollmentRemoved({ ...record, nativePushEnrollment: record.liveActivityEnrollment }, state)
              ) {
                const { liveActivity: _activity, liveActivityEnrollment: _binding, ...base } = held;
                held = base;
              }
              return held;
            });
            if (next.every((record, index) => record === trusted[index])) return true;
            if (!(await writeJson(trustedDevicesPath, next))) return false;
            trusted = next;
            return true;
          });
        }),
    },
    settings: () => current,
    async settingsForRestore() {
      const raw = await readState(settingsPath);
      if (raw === undefined) return undefined;
      try {
        return parseRemoteAccessSettings(JSON.parse(raw) as unknown);
      } catch {
        // Invalid JSON cannot authorize automatic exposure, even if the cached settings were valid.
        return undefined;
      }
    },
    credentials: () => registered,

    saveCredential: (credential) =>
      stateWrites.forKey(credentialsPath)(async () => {
        const next = [...registered.filter((held) => held.id !== credential.id), credential];
        if (!(await writeJson(credentialsPath, next))) throw new Error('Passkey could not be saved.');
        registered = next;
      }),

    removeCredential: (id) =>
      stateWrites.forKey(credentialsPath)(async () => {
        const next = registered.filter((held) => held.id !== id);
        if (next.length === registered.length) return false;
        if (!(await writeJson(credentialsPath, next))) return false;
        registered = next;
        return true;
      }),

    trustedDevices: () => trusted,

    saveTrustedDevice: (record) =>
      stateWrites.forKey(trustedDevicesPath)(async () => {
        const others = trusted.filter((held) => held.id !== record.id);
        if (others.length === trusted.length && trusted.length >= TRUSTED_DEVICE_LIMIT) return false;
        const next = [...others, record];
        if (!(await writeJson(trustedDevicesPath, next))) return false;
        trusted = next;
        return true;
      }),

    removeTrustedDevice: (id) =>
      stateWrites.forKey(trustedDevicesPath)(async () => {
        const next = trusted.filter((held) => held.id !== id);
        if (next.length === trusted.length) return false;
        if (!(await writeJson(trustedDevicesPath, next))) return false;
        trusted = next;
        return true;
      }),

    save: (settings) =>
      stateWrites.forKey(settingsPath)(async () => {
        const next = structuredClone(settings);
        if (await writeJson(settingsPath, serializeRemoteAccessSettings(next))) current = next;
      }),
  };
}
