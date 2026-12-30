import { PO_SAVED_CONFIG_CONTRACT, PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_PLAN_CONTEXT_CONTRACT, PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, defineService, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { publishPlanLatentOffers } from '../../../../services/latentOffers';
import { createMcpToolCatalog, PLAN_MCP_TOOLS_CONTRACT } from '../../../../services/mcpTools';
import { createPlanServerApi } from '../../../../services/planApi';
import { createPlanModes, PLAN_MODES_CONTRACT, PLAN_OWNER_SETTINGS } from '../../../../services/planModes';
import type { PlanModes } from '../../../../services/planModes/type';
import { createPlanServerSession } from '../../../../services/planServerSession';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';

const buildSession = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const path = yield* Path.Path;
  const invocation = yield* PoInvocation;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const owner = scope.resolve(PLAN_OWNER_SETTINGS);
  const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
  const fileSystem = scope.resolve(PO_FS_CONTRACT);
  const homeDirectory =
    agent.context.configHomeDirectory ?? host.context.homeDirectory ?? host.context.environment?.HOME;
  // The host's shared copy, so a Settings or planAdmin write reaches this picker. A session-only host keeps its own.
  let own: PlanModes | undefined;
  const planModes = (): PlanModes =>
    scope.resolve(PLAN_MODES_CONTRACT) ?? (own ??= createPlanModes(false, invocation, !!owner));
  const session = createPlanServerSession(agent, {
    path,
    invocation,
    guardedFiles,
    homeDirectory,
    fileSystem,
    packageResource: scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT),
    ...(fileSystem && homeDirectory
      ? {
          planModes: {
            service: planModes,
            runtime: {
              path,
              hostConfig: () => scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.host ?? scope.resolve(PO_HOST_CONFIG_CONTRACT),
              workspaceConfig: () =>
                scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.workspace ?? scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
              fs: fileSystem,
              homeDirectory,
              environment: agent.context.configEnvironment
                ? { ...agent.context.environment, PO_HOME: agent.context.configEnvironment.PO_HOME }
                : (agent.context.environment ?? {}),
              workspaceRoot: agent.context.configRoot ?? agent.context.repoRoot,
            },
          },
        }
      : {}),
  });
  const unmount = session.mount(scope);
  yield* Effect.addFinalizer(() => Effect.promise(unmount));
  const stopLatent = publishPlanLatentOffers(scope, () => agent.context.selection);
  yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
  return {
    api: createPlanServerApi(path, fileSystem, invocation, guardedFiles, scope.resolve(WorkspaceEngine)?.repository),
    tools: session.tools,
    hooks: session.hooks,
    resources: session.resources,
    context: { snapshot: () => session.contextSnapshot() },
  };
});

const ROOT_ID = '@agimon-ai/po-plan/session';
const session = Effect.suspend(
  (): Effect.Effect<Effect.Success<typeof buildSession>, never, PoRootIdentity<typeof ROOT_ID>> => planRoot.tag,
);

const planRoot = defineRoot(buildSession, {
  exclusive: true,
  id: ROOT_ID,
  inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
  services: [
    defineService(
      PO_PLAN_CONTEXT_CONTRACT,
      Effect.map(session, (runtime) => runtime.context),
    ),
    defineService(
      PLAN_MCP_TOOLS_CONTRACT,
      Effect.map(session, (runtime) => createMcpToolCatalog(runtime.tools)),
    ),
  ],
});

export default planRoot;
