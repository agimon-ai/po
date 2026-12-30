import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import {
  PO_CONFIG_CHANGED_EVENT,
  PO_GLOBAL_CONFIG_WRITER_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_STORE_CONTRACT,
} from '../../../schemas/configContract';
import { createWorkspaceConfigService } from '../../../services/config';
import { createConfigStore, unavailableConfigStore } from '../../../services/configStore';
import { ConfigWorkspaceEngine, makeConfigEngine } from '../../../services/workspaceEngine';
const MISSING_WORKSPACE_CONTEXT = 'Missing admitted workspace configuration context.';

const source = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  // A session-only mount builds enclosing roots but publishes neither saved source.
  const context = host.scope === 'workspace' ? host.context : undefined;
  const environment = context?.environment ?? {};
  const homeDirectory = context?.homeDirectory ?? environment.HOME;
  if (!homeDirectory || !context?.workspaceRoot) {
    const unavailable = (): never => {
      throw new Error(MISSING_WORKSPACE_CONTEXT);
    };
    return {
      get path() {
        return unavailable();
      },
      read: async () => unavailable(),
      merged: async () => unavailable(),
    };
  }
  return createWorkspaceConfigService({
    path,
    fs,
    homeDirectory,
    environment,
    workspaceRoot: context.workspaceRoot,
  });
});

/** Workspace config over host and global. Workspace writes announced by a session are relayed to its siblings once. */
const store = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const context = host.scope === 'workspace' ? host.context : undefined;
  const environment = context?.environment ?? {};
  const homeDirectory = context?.homeDirectory ?? environment.HOME;
  if (!homeDirectory || !context?.workspaceRoot) return unavailableConfigStore('workspace', MISSING_WORKSPACE_CONTEXT);
  scope.own(
    scope.on(PO_CONFIG_CHANGED_EVENT, (change) => {
      if (!change.relayed && change.layer === 'workspace')
        scope.broadcast(PO_CONFIG_CHANGED_EVENT, { ...change, relayed: true });
    }),
  );
  return createConfigStore({
    onNotice: (message) => host.context.onNotice(message),
    path,
    level: 'workspace',
    fs,
    context: BACKGROUND_CONTEXT,
    homeDirectory,
    environment,
    workspaceRoot: context.workspaceRoot,
    globalWriter: () => scope.resolve(PO_GLOBAL_CONFIG_WRITER_CONTRACT),
    // Up to the host for host and global writes, down to this workspace's sessions for workspace writes.
    publish: (change) => {
      scope.emit(PO_CONFIG_CHANGED_EVENT, change);
      if (change.layer === 'workspace') scope.broadcast(PO_CONFIG_CHANGED_EVENT, { ...change, relayed: true });
    },
    follow: (listener) => scope.on(PO_CONFIG_CHANGED_EVENT, listener),
  });
});

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-config/workspace',
  exclusive: true,
  inject: [PO_FS_CONTRACT],
  services: [
    defineService(ConfigWorkspaceEngine, makeConfigEngine),
    defineService(PO_WORKSPACE_CONFIG_CONTRACT, source),
    defineService(PO_WORKSPACE_CONFIG_STORE_CONTRACT, store),
  ],
});
