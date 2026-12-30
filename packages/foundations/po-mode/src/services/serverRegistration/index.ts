import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';

import type { PoHeadlessMode } from '../../schemas/headless';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '../../schemas/mode';
import type { ModeOwner } from '../modeDefinition';

export type ServerMode = PoHeadlessMode | ModeOwner<Parameters<PoHeadlessMode['handleAction']>[2]>;

/**
 * Registers modes with a catalog and returns the disposer that withdraws them in reverse order. Use from
 * synchronous `scope.follow` callbacks; `owner` is the package name the host checks in `assertActive`.
 */
export function registerServerModes(
  agent: PoHeadlessHostService,
  catalog: ModeCatalogService,
  modes: readonly ServerMode[],
  owner: string,
): () => void {
  const cleanups: Array<() => void> = [];
  for (const mode of modes) {
    const definition = 'definition' in mode ? mode.definition : mode;
    const handle = catalog.registerOwner({
      ...definition,
      ...('definition' in mode
        ? {
            descriptor: mode.currentDescriptor?.() ?? mode.definition.descriptor,
            initialState: mode.state(),
          }
        : {}),
      handleAction(id, args, execution) {
        agent.assertActive(owner);
        return definition.handleAction(id, args, { ...execution, context: agent.context });
      },
    });
    cleanups.push(() => handle.dispose());
    if ('definition' in mode) {
      cleanups.push(() => mode.detach());
      mode.attach(handle);
      cleanups.push(agent.subscribeSelection(() => mode.publish()));
    }
  }
  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  };
}

/**
 * Registers modes for the enclosing root's lifetime. Run inside a root that injects PoHeadlessHost and
 * PO_MODE_CATALOG_CONTRACT; every registration is released by the root's scope.
 */
export const serverModes = (modes: readonly ServerMode[], owner: string) =>
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const catalog = yield* PO_MODE_CATALOG_CONTRACT;
    const dispose = registerServerModes(agent, catalog, modes, owner);
    yield* Effect.addFinalizer(() => Effect.sync(dispose));
  });
