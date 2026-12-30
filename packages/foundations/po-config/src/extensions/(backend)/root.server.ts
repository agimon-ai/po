import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import {
  PO_CONFIG_CHANGED_EVENT,
  PO_GLOBAL_CONFIG_WRITER_CONTRACT,
  PO_HOST_CONFIG_CONTRACT,
  PO_HOST_CONFIG_STORE_CONTRACT,
} from '../../schemas/configContract';
import { createHostConfigService } from '../../services/config';
import { createConfigStore, unavailableConfigStore } from '../../services/configStore';

const MISSING_HOST_CONTEXT = 'Missing admitted host configuration context.';

const source = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  // A session-only mount builds enclosing roots but publishes neither saved source.
  const context = host.scope === 'host' ? host.context : undefined;
  const environment = context?.environment ?? {};
  const homeDirectory = context?.homeDirectory ?? environment.HOME;
  if (!homeDirectory) {
    const unavailable = (): never => {
      throw new Error(MISSING_HOST_CONTEXT);
    };
    return {
      get path() {
        return unavailable();
      },
      read: async () => unavailable(),
      global: async () => unavailable(),
    };
  }
  return createHostConfigService({ path, fs, homeDirectory, environment });
});

/** Host config with the portable global layer beneath it. Host and global writes are relayed to every scope once. */
const store = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const context = host.scope === 'host' ? host.context : undefined;
  const environment = context?.environment ?? {};
  const homeDirectory = context?.homeDirectory ?? environment.HOME;
  if (!homeDirectory) return unavailableConfigStore('host', MISSING_HOST_CONTEXT);
  // A host or global write announced below, such as an approved session write, reaches every sibling once.
  scope.own(
    scope.on(PO_CONFIG_CHANGED_EVENT, (change) => {
      if (!change.relayed && (change.layer === 'host' || change.layer === 'global'))
        scope.broadcast(PO_CONFIG_CHANGED_EVENT, { ...change, relayed: true });
    }),
  );
  return createConfigStore({
    onNotice: (message) => host.context.onNotice(message),
    path,
    level: 'host',
    fs,
    context: BACKGROUND_CONTEXT,
    homeDirectory,
    environment,
    globalWriter: () => scope.resolve(PO_GLOBAL_CONFIG_WRITER_CONTRACT),
    publish: (change) => scope.broadcast(PO_CONFIG_CHANGED_EVENT, { ...change, relayed: true }),
    follow: (listener) => scope.on(PO_CONFIG_CHANGED_EVENT, listener),
  });
});

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    return { fs, level: host.scope };
  }),
  {
    id: '@agimon-ai/po-config/host',
    exclusive: true,
    inject: [PO_FS_CONTRACT],
    services: [defineService(PO_HOST_CONFIG_CONTRACT, source), defineService(PO_HOST_CONFIG_STORE_CONTRACT, store)],
  },
);
