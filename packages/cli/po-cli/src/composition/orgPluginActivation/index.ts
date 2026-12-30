import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { findPluginManifestPathAsync } from '@agimon-ai/po-config/domains';
import {
  ORG_ACTIVATION_FILE,
  orgPluginFileHash,
  parseOrgPluginMemberships,
  withSettingsWrite,
  type OrgPluginMembership,
} from '@agimon-ai/po-config/presets';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { declaredServerPackagesOf, parsePoWebBrainMetadata } from '@agimon-ai/po-core/serverPlugin';
import { verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';

import { path } from '../../bin/hostBootstrap';
import { stagePrivateOrgPackage } from '../layerPackageInstaller';
import {
  orgLibraryPin,
  sameOrgLibraryPin,
  type OrgLibraryActivation,
  type OrgLibraryPin,
  type OrgLibraryRelease,
} from '../orgPluginLibrary';
import { withSyncLock } from '../syncService';

interface Options {
  fs: FileSystem;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  globalRoot: string;
  reconcile: (packages: readonly string[]) => Promise<void>;
}
interface Dependencies {
  stageInstaller?: typeof stagePrivateOrgPackage;
  lock?: <T>(action: () => Promise<T>) => Promise<T>;
}
const io = BACKGROUND_CONTEXT;
const pinOf = (pin: OrgLibraryPin) =>
  orgLibraryPin({
    issuer: pin.issuer,
    org: pin.org,
    ...(pin.personalOwner !== undefined ? { personalOwner: pin.personalOwner } : {}),
    name: pin.name,
    version: pin.version,
    sha256: pin.sha256,
    integrity: pin.integrity,
  });

/** One atomic host membership publication; cached files alone never enable a plugin. */
export function createOrgPluginActivation(
  options: Options,
  dependencies: Dependencies = {},
): OrgLibraryActivation & { revokePersonal(): Promise<void> } {
  const home = globalPoConfigDirectory(options.homeDirectory, options.environment, path);
  const stateFile = path.join(home, ORG_ACTIVATION_FILE);
  const lock =
    dependencies.lock ??
    (<T>(action: () => Promise<T>) => withSyncLock(options.globalRoot, new AbortController().signal, action));
  const read = async () => parseOrgPluginMemberships(await readTextIfExists(options.fs, stateFile, io), home, path);
  const publish = async (plugins: OrgPluginMembership[]) => {
    getOrThrow(await options.fs.createDir(home, { recursive: true }, io));
    await writeFileAtomic(options.fs, stateFile, `${JSON.stringify({ version: 1, plugins })}\n`, io, path);
  };
  let pending: Promise<unknown> = Promise.resolve();
  let pendingUnload = false;
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    const result = pending.then(action);
    pending = result.catch(() => undefined);
    return result;
  };
  return {
    async revokePersonal() {
      await withSettingsWrite(async () => {
        const previous = await read();
        const org = previous.filter(({ pin }) => !Object.hasOwn(pin, 'personalOwner'));
        if (org.length !== previous.length) await publish(org);
      });
    },
    activate(release: OrgLibraryRelease, bytes: Uint8Array, commit = async () => {}) {
      return serial(async () => {
        const pin = pinOf(release);
        if (
          release.removed ||
          !['agent', 'runtime'].includes(release.kind) ||
          bytes.byteLength !== release.size ||
          orgPluginFileHash(bytes) !== pin.sha256
        )
          throw new Error('Organization release is removed or its exact archive pin does not match.');
        const verified = await verifiedArchiveFiles(
          bytes,
          pin.integrity,
          release.compiledWasm?.length
            ? { compiledWasm: { paths: release.compiledWasm, fileBytes: 32 * 1024 * 1024 } }
            : undefined,
        );
        const manifestBytes = verified.get('package.json');
        if (!manifestBytes) throw new Error('Private package has no package.json.');
        const admittedManifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<string, unknown>;
        if (admittedManifest.name !== pin.name || admittedManifest.version !== pin.version)
          throw new Error('Private package identity mismatch.');
        // Dependency archives are not part of this exact-pin admission. Never resolve them through a public registry.
        for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
          if (admittedManifest[field] && Object.keys(admittedManifest[field] as object).length)
            throw new Error(
              `Private package ${field} require separately admitted dependencies and cannot be activated.`,
            );
        }
        delete admittedManifest.devDependencies;
        const expectedFiles = Object.fromEntries(
          [...verified].map(([relative, content]) => [
            relative,
            orgPluginFileHash(
              relative === 'package.json'
                ? new TextEncoder().encode(`${JSON.stringify(admittedManifest, null, 2)}\n`)
                : content,
            ),
          ]),
        );
        let previous: OrgPluginMembership[] = [];
        let next: OrgPluginMembership[] = [];
        await lock(async () => {
          const directory = getOrThrow(
            await options.fs.canonicalPath(
              await (dependencies.stageInstaller ?? stagePrivateOrgPackage)({
                ...options,
                pin: {
                  name: pin.name,
                  version: pin.version,
                  integrity: pin.integrity,
                  privateArchive: { sha256: pin.sha256, compiledWasm: release.compiledWasm, read: async () => bytes },
                },
              }),
              io,
            ),
          );
          const manifest = JSON.parse(
            getOrThrow(await options.fs.readTextFile(path.join(directory, 'package.json'), io)),
          ) as Record<string, unknown>;
          if (manifest.name !== pin.name || manifest.version !== pin.version)
            throw new Error('Private package identity mismatch.');
          if (release.kind === 'runtime') {
            const contributions = declaredServerPackagesOf(directory, manifest);
            const assertFile = (relative: unknown) => {
              if (typeof relative !== 'string') throw new Error('Invalid private runtime contribution.');
              const file = path.resolve(directory, relative);
              if (
                !file.startsWith(`${directory}${path.sep}`) ||
                expectedFiles[path.relative(directory, file).split(path.sep).join('/')] === undefined
              )
                throw new Error('Private runtime contribution is not in the verified archive.');
            };
            for (const contribution of contributions) assertFile(contribution.dist);
            const pi = manifest.pi as { extensions?: unknown } | undefined;
            const web = manifest.poWeb as { client?: unknown; brain?: unknown } | undefined;
            if (pi?.extensions !== undefined) {
              if (!Array.isArray(pi.extensions)) throw new Error('Invalid private runtime extensions.');
              for (const extension of pi.extensions) assertFile(extension);
            }
            if (web !== undefined) {
              assertFile(web.client);
              if (web.brain !== undefined && !parsePoWebBrainMetadata(web.brain))
                throw new Error('Invalid private web metadata.');
            }
            if (!contributions.length && !web && !(Array.isArray(pi?.extensions) && pi.extensions.length))
              throw new Error('Private runtime has no supported contribution.');
          }
          if (release.kind === 'agent') {
            const file = await findPluginManifestPathAsync(options.fs, directory, io, path);
            if (!file) throw new Error('Private agent has no plugin manifest.');
            const agent = JSON.parse(getOrThrow(await options.fs.readTextFile(file, io))) as Record<string, unknown>;
            if (agent.name !== pin.name || agent.version !== pin.version)
              throw new Error('Private agent identity mismatch.');
          }
          const files: Record<string, string> = {};
          const walk = async (folder: string): Promise<void> => {
            for (const item of getOrThrow(await options.fs.listDir(folder, io))) {
              const target = path.join(folder, item.name);
              if (item.kind === 'directory') await walk(target);
              else if (item.kind === 'file')
                files[path.relative(directory, target).split(path.sep).join('/')] = orgPluginFileHash(
                  getOrThrow(await options.fs.readBinaryFile(target, io)),
                );
              else throw new Error('Private package contains a non-regular file.');
            }
          };
          await walk(directory);
          if (
            Object.keys(files).length !== Object.keys(expectedFiles).length ||
            Object.entries(expectedFiles).some(([relative, digest]) => files[relative] !== digest)
          )
            throw new Error('Private staged files do not match the verified archive.');
          await withSettingsWrite(async () => {
            previous = await read();
            next = [
              ...previous.filter((member) => member.pin.name !== pin.name),
              { pin, kind: release.kind, directory, files },
            ];
            await publish(next);
          });
        });
        try {
          await commit();
          await options.reconcile(release.kind === 'runtime' ? [pin.name] : []);
        } catch (error) {
          await withSettingsWrite(() => publish(previous));
          try {
            await options.reconcile(
              previous.filter((member) => member.kind === 'runtime').map((member) => member.pin.name),
            );
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Organization activation and rollback reconciliation failed.',
            );
          }
          throw error;
        }
      });
    },
    retain(inputs: readonly OrgLibraryPin[]) {
      return serial(async () => {
        const pins = inputs.map(pinOf);
        const retained = await withSettingsWrite(async () => {
          const previous = await read();
          const surviving = previous.filter((member) => pins.some((pin) => sameOrgLibraryPin(member.pin, pin)));
          if (surviving.length !== previous.length) {
            await publish(surviving);
            pendingUnload = true;
          }
          return surviving.map((member) => member.pin);
        });
        if (pendingUnload) {
          await options.reconcile([]);
          pendingUnload = false;
        }
        return retained;
      });
    },
    deactivate(input: OrgLibraryPin) {
      return serial(async () => {
        const pin = pinOf(input);
        await withSettingsWrite(async () => {
          const previous = await read();
          await publish(previous.filter((member) => !sameOrgLibraryPin(member.pin, pin)));
        });
        // Revocation is fail-closed: a reload failure must not restore revoked membership.
        pendingUnload = true;
        await options.reconcile([]);
        pendingUnload = false;
      });
    },
  };
}
