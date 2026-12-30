import { domainNamesOf, sharedSkillsFor } from '@agimon-ai/po-config/domains';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import {
  ContextualCache,
  defineServiceContract,
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
  watchFilesScoped,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path, Scope } from 'effect';

import { SKILL_INVENTORY_FRESH_MS } from '../../constants/skillInventory';
import { SKILL_INVENTORY_SERVICE } from '../../constants/skillInventoryContract';
import type { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import type { SkillInventory } from '../../types/skillInventoryContract';
import type { ServerSkillInventory } from '../../types/skills';
import { discoverServerSkills } from '../serverInventory';

export const SKILL_INVENTORY_CONTRACT = defineServiceContract<SkillInventory>()(SKILL_INVENTORY_SERVICE, {
  scope: 'workspace',
  description: 'Shared skill metadata grouped by domain and plugin for this workspace.',
});

// Keep the workspace listener outside the reader closure, which captures the requesting session.
function staleListener(entry: { stale: boolean }) {
  return () => {
    entry.stale = true;
  };
}

// Bound the number of different checkout/catalog watches retained by a long-lived workspace.
const MAX_INVENTORIES = 16;

export const createSkillInventory = Effect.gen(function* () {
  const fileWatch = yield* PO_FILE_WATCH_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const cache = yield* ContextualCache.make<string, ServerSkillInventory, SkillDiscoveryError>(MAX_INVENTORIES);

  const read: SkillInventory['read'] = Effect.fnUntraced(function* (execution, discovery, refresh, onCoalesced) {
    const home = scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory;
    const { repoRoot, cwd, environment, configHomeDirectory } = execution;
    // Only discovery locators cross into a shared scan, never session callbacks or profile secrets.
    const { HOME, PO_HOME, PO_ENVIRONMENT, PO_SKILL_DIRS, PO_COMPOSITION_FINGERPRINT } = environment;
    const input = { repoRoot, cwd, configHomeDirectory, environment: { HOME, PO_HOME, PO_ENVIRONMENT, PO_SKILL_DIRS } };
    const extra = readHarnessState(input.environment, undefined, path).skillDirectories ?? [];
    const manifest = discovery.manifest;
    const domains = manifest ? domainNamesOf(manifest).map((name) => [name, sharedSkillsFor(manifest, [name])]) : [];
    // Include resolved paths, order, subsets and gates, not the selected domains or the session id.
    const key = JSON.stringify([
      input,
      home,
      execution.configRoot,
      execution.configEnvironment,
      PO_COMPOSITION_FINGERPRINT,
      execution.caller,
      execution.forkReadonly,
      execution.restrictedTools,
      execution.allowedMembers,
      execution.callerToolNames,
      domains,
      discovery.domains,
      discovery.error,
    ]);
    if (refresh) yield* cache.invalidate(key);
    return yield* cache.read(
      key,
      (entry) =>
        Effect.gen(function* () {
          const directories = new Set([
            path.join(repoRoot, '.po', 'skills'),
            path.join(repoRoot, '.claude', 'skills'),
            ...extra,
          ]);
          const manifests = new Set<string>();
          for (const result of Object.values(discovery.domains)) {
            if ('error' in result) continue;
            for (const plugin of result.plugins) {
              directories.add(path.join(plugin.directory, 'skills'));
              manifests.add(path.join(plugin.directory, 'package.json'));
            }
          }
          const targets = [
            ...Array.from(directories, (directory) => ({ path: directory, recursive: true })),
            ...Array.from(manifests, (file) => ({ path: file })),
          ];

          const signal = yield* Effect.abortSignal;
          const watch = yield* watchFilesScoped(fileWatch, targets, staleListener(entry), BACKGROUND_CONTEXT).pipe(
            Scope.provide(entry.scope),
            Effect.option,
          );
          if (watch._tag === 'None') entry.expiresAt = Date.now() + SKILL_INVENTORY_FRESH_MS;
          const result = yield* discoverServerSkills(
            input,
            fs,
            signal,
            discovery,
            undefined,
            scope.resolve(PO_WORKER_THREADS_CONTRACT),
            home,
          ).pipe(Effect.provideService(Path.Path, path));
          if (result.inventory.diagnostics.length) entry.expiresAt = Date.now() + SKILL_INVENTORY_FRESH_MS;
          return result;
        }),
      (status) => {
        if (status === 'coalesced') onCoalesced?.();
      },
    );
  });
  return { read } satisfies SkillInventory;
});
