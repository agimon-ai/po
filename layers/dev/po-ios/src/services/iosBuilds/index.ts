import { PO_SHARE_FILE_REMOTE_OFF_MESSAGE } from '@agimon-ai/po-core/packageApi';
import type { ScopedPoDbNamespace, ScopedPoDbSessionHook } from '@agimon-ai/po-db';
import { eq } from 'drizzle-orm';
import { Semaphore } from 'effect';

import type { IosBuildView } from '../../types/iosUi';
import { withPermit } from '../iosPermit';
import { storage } from '../poolStore/storage';
import type { IosBuilds, IosBuildsOptions, RegisteredIosBuild } from './type';

function validPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value
      .split('')
      .some((character) => character === '\\' || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !part.includes(':'))
  );
}

function invalidName(name: string): boolean {
  return name
    .split('')
    .some(
      (character) =>
        character === '/' || character === '\\' || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    );
}

function view(build: RegisteredIosBuild): IosBuildView {
  return {
    id: build.id,
    name: build.name,
    size: build.size,
    artifactPath: build.artifactPath,
    registeredAt: build.registeredAt,
  };
}

function records(value: unknown, sessionId: string): RegisteredIosBuild[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid iOS build registry.');
  return value.map((entry: unknown) => {
    const build = entry as Partial<RegisteredIosBuild> | null;
    if (
      !build ||
      build.sessionId !== sessionId ||
      typeof build.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,128}$/u.test(build.id) ||
      !validPath(build.artifactPath) ||
      typeof build.name !== 'string' ||
      !build.name ||
      invalidName(build.name) ||
      typeof build.registeredAt !== 'string' ||
      !Number.isFinite(Date.parse(build.registeredAt)) ||
      typeof build.identity !== 'string' ||
      !build.identity ||
      !Number.isSafeInteger(build.size) ||
      (build.size ?? -1) < 0
    )
      throw new Error('Invalid or foreign iOS build registry.');
    return build as RegisteredIosBuild;
  });
}

/** Registration is a trusted code-mode producer action, not inferred from artifact inventory. */
export function createIosBuilds(options: IosBuildsOptions): IosBuilds {
  const registry = Semaphore.makeUnsafe(1);
  const load = () =>
    withPermit(options.invocation, registry, async () => records(await options.registry.read(), options.sessionId));
  const open = async (build: RegisteredIosBuild) => {
    const opened = await options.openArtifact(build.artifactPath);
    if (opened.identity !== build.identity || opened.size !== build.size) {
      await opened.close();
      throw new Error('Registered iOS build changed.');
    }
    return opened;
  };
  return {
    artifactDirectory: options.artifactDirectory,
    async latest() {
      const build = (await load()).at(-1);
      if (build === undefined) return undefined;
      try {
        const opened = await open(build);
        await opened.close();
        return view(build);
      } catch {
        // Missing, changed or inaccessible builds must not be advertised as downloadable.
        return undefined;
      }
    },
    register(input) {
      return withPermit(options.invocation, registry, async () => {
        if (
          !validPath(input.artifactPath) ||
          Object.keys(input).some((key) => key !== 'artifactPath' && key !== 'name')
        )
          throw new Error('Register an artifact-relative build path only.');
        const name = input.name ?? input.artifactPath.split('/').at(-1)!;
        if (typeof name !== 'string' || !name.trim() || name.length > 255 || invalidName(name))
          throw new Error('Invalid build name.');
        const opened = await options.openArtifact(input.artifactPath);
        const { size, identity } = opened;
        await opened.close();
        if (!Number.isSafeInteger(size) || size < 0 || !identity) throw new Error('Build must be a regular file.');
        const build: RegisteredIosBuild = {
          id: crypto.randomUUID(),
          sessionId: options.sessionId,
          artifactPath: input.artifactPath,
          name,
          registeredAt: new Date().toISOString(),
          size,
          identity,
        };
        await options.registry.write([build]);
        return view(build);
      });
    },
    async share(buildId) {
      const build = (await load()).find((entry) => entry.id === buildId);
      if (build === undefined)
        return { ok: false, reason: 'missing', message: 'This build is not registered in this session.' };
      try {
        const opened = await open(build);
        await opened.close();
      } catch {
        return {
          ok: false,
          reason: 'changed',
          message: 'This build changed, was removed, or is no longer accessible. Register a new build.',
        };
      }
      if (options.shareRegisteredFile === undefined)
        return { ok: false, reason: 'unavailable', message: 'This host cannot share registered builds.' };
      try {
        const shared = await options.shareRegisteredFile({ fileName: build.name, open: () => open(build) });
        return { ok: true, url: shared.url, expiresAt: shared.expiresAt };
      } catch (error) {
        return error instanceof Error && error.message === PO_SHARE_FILE_REMOTE_OFF_MESSAGE
          ? { ok: false, reason: 'remote-off', message: 'Remote access is off. Turn it on to download this build.' }
          : { ok: false, reason: 'unavailable', message: 'This build cannot be shared right now.' };
      }
    },
  };
}

/** A purged session's latest-build slot. Idempotent; runs inside po/db's purge transaction. */
export const removeIosBuildsSession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  const {
    db,
    tables: { builds_latest: t },
  } = storage(tx);
  await db.delete(t).where(eq(t.session_id, sessionId));
};
export function createIosBuildRegistry(
  namespace: ScopedPoDbNamespace,
  sessionId: string,
): IosBuildsOptions['registry'] {
  const {
    db,
    tables: { builds_latest: t },
  } = storage(namespace);
  return {
    async read() {
      const [row] = await db.select().from(t).where(eq(t.session_id, sessionId));
      return row === undefined ? undefined : (JSON.parse(row.registration_json) as unknown);
    },
    async write(value) {
      const validated = records(value, sessionId);
      if (validated.length !== 1) throw new Error('Expected one latest registered iOS build.');
      const registration_json = JSON.stringify(validated);
      await db
        .insert(t)
        .values({ session_id: sessionId, registration_json })
        .onConflictDoUpdate({ target: t.session_id, set: { registration_json } });
    },
  };
}
