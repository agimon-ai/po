import { poConfigCandidates } from '@agimon-ai/po-config/layeredConfig';
import { discoverProfilesAsync, type ProfileManagementCatalog } from '@agimon-ai/po-config/profiles';

import { skillRevision } from '../profileSkillStore';

type Discover = typeof discoverProfilesAsync;
type Operation = 'exists' | 'canonicalPath' | 'fileInfo' | 'listDir' | 'readTextFile' | 'readBinaryFile';
type Probe = { operation: Operation; file: string; revision: string };

// Never retain the loader's closure (it captures the admitted environment), or a catalog
// carrying session defaults, grants, vault references or provider bindings.
function reusable(catalog: ProfileManagementCatalog) {
  return (
    !catalog.launchGrants &&
    !catalog.diagnostics &&
    catalog.profiles.every(
      ({ profile, browserGrants }) =>
        !browserGrants && !profile.integration && !profile.secrets && !Object.keys(profile.env).length,
    )
  );
}

export function definitionDiscovery(): Discover {
  let last: { key: string; probes: Probe[]; catalog: ProfileManagementCatalog } | undefined;
  const pending = new Map<string, Promise<void>>();
  return async (fs, root, context, home, environment, path) => {
    const key = JSON.stringify(poConfigCandidates('profiles.yaml', root, home, environment, path));
    // Wait only for publication, never for another session’s result or error.
    const flight = pending.get(key);
    if (flight) await flight;
    // Validate through this caller's capabilities, in discovery order. Stop before reading
    // dependent paths when a config, directory listing or symlink target changes.
    const previous = last;
    if (previous?.key === key) {
      let valid = true;
      for (const probe of previous.probes) {
        const result = await fs[probe.operation](probe.file, context);
        if ((await revision(result)) !== probe.revision) {
          valid = false;
          break;
        }
      }
      if (valid) {
        const catalog = structuredClone(previous.catalog);
        return { profiles: catalog.profiles.map((entry) => entry.profile), management: () => catalog };
      }
    }
    const gate = Promise.withResolvers<void>();
    pending.set(key, gate.promise);
    try {
      const probes = new Map<string, Probe>();
      let failed = false;
      async function record<T extends Result>(operation: Operation, file: string, read: Promise<T>): Promise<T> {
        try {
          const result = await read;
          const digest = await revision(result);
          const id = JSON.stringify([operation, file]);
          const prior = probes.get(id);
          if (!digest || (prior && prior.revision !== digest)) failed = true;
          else probes.set(id, { operation, file, revision: digest });
          return result;
        } catch (error) {
          failed = true;
          throw error;
        }
      }
      const tracked: typeof fs = Object.create(fs);
      tracked.exists = (file, ctx) => record('exists', file, fs.exists(file, ctx));
      tracked.canonicalPath = (file, ctx) => record('canonicalPath', file, fs.canonicalPath(file, ctx));
      tracked.fileInfo = (file, ctx) => record('fileInfo', file, fs.fileInfo(file, ctx));
      tracked.listDir = (file, ctx) => record('listDir', file, fs.listDir(file, ctx));
      tracked.readTextFile = (file, ctx) => record('readTextFile', file, fs.readTextFile(file, ctx));
      tracked.readBinaryFile = (file, ctx) => record('readBinaryFile', file, fs.readBinaryFile(file, ctx));
      const found = await discoverProfilesAsync(tracked, root, context, home, environment, path);
      if (!failed) {
        try {
          const catalog = found.management();
          if (reusable(catalog)) last = { key, probes: [...probes.values()], catalog: structuredClone(catalog) };
        } catch {
          // Leave management errors to the caller's existing warning path.
        }
      }
      return found;
    } finally {
      if (pending.get(key) === gate.promise) pending.delete(key);
      gate.resolve();
    }
  };
}

type Result = Awaited<ReturnType<Parameters<Discover>[0][Operation]>>;
async function revision(result: Result) {
  if (!result.ok) return result.error.code === 'not_found' ? 'missing' : undefined;
  return skillRevision(JSON.stringify(result.value, (key, value) => (key === 'atimeMs' ? undefined : value)));
}
