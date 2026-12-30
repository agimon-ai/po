import {
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_MCP_ADMIN_CONTRACT } from '@agimon-ai/po-vault';
import { Context, Effect, Layer, Path } from 'effect';

import { createMcpHostSettings } from '../../../services/mcpHostSettings';

// Memoize settings per host build, but resolve late bindings on every read.
const makeCapabilities = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const path = yield* Path.Path;
  const fs = () => scope.resolve(PO_FS_CONTRACT);
  const hostRuntime = () => scope.resolve(PO_HOST_RUNTIME_CONTRACT);
  return {
    fs,
    fileWatch: () => scope.resolve(PO_FILE_WATCH_CONTRACT),
    hostRuntime,
    path,
    vault: () => scope.resolve(PO_ENVIRONMENT_MCP_ADMIN_CONTRACT),
    settings: createMcpHostSettings(path, fs),
  };
});
const Capabilities = Context.Service<Effect.Success<typeof makeCapabilities>>('po-mcp/host-capabilities');
const layer = Layer.effect(Capabilities, makeCapabilities);
export const hostCapabilities = Effect.provide(Capabilities, layer);
