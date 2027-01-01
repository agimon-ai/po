import { PO_POSITIONS_CONTRACT, type PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineMcpTool } from '@agimon-ai/po-core/mcpFacet';
import { PO_PERSON_TIME_ZONE_SERVICE, type PoPersonTimeZone } from '@agimon-ai/po-core/personTimeZone';
import { type FileSystem, PO_FS_SERVICE } from '@agimon-ai/po-core/platform';
import {
  PO_HOST_PROCESS_CONTRACT,
  PO_SERVER_HOST_SERVICE,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';

import { RemoteTaskParamsSchema } from '../../../../../schemas/task';
import { getMaxTasks } from '../../../../../services/config';
import { resolveSessionKey } from '../../../../../services/paths';
import type { ProcessLivenessHost } from '../../../../../services/processLiveness';
import { TaskStore } from '../../../../../services/taskStore';
import { completionOrigin } from '../../../../../services/taskStore/completions';
import { createHeadlessTaskTool } from '../../../../../services/taskTool';

export default defineMcpTool(({ execution, services, path }: PoMcpPluginContext) => {
  if (!path) throw new Error('Task MCP requires host paths');
  // Same filesystem capability and store root as the session plugin, so both surfaces see one task list.
  const store = new TaskStore({
    completionOrigin: (sessionId) =>
      completionOrigin(
        services.get<PoServerHostService>(PO_SERVER_HOST_SERVICE)?.context.workspaceId,
        sessionId,
        services.get<PoPositionsService>(PO_POSITIONS_CONTRACT.name),
      ),
    path,
    cwd: execution.cwd,
    env: execution.environment,
    fileSystem: services.get<FileSystem>(PO_FS_SERVICE),
    hostProcess: services.get<ProcessLivenessHost & { readonly pid: number }>(PO_HOST_PROCESS_CONTRACT.name),
    homeDirectory: services.get<PoServerHostService>(PO_SERVER_HOST_SERVICE)?.context.homeDirectory,
  });
  store.configureSession(resolveSessionKey(execution.sessionId, execution.environment));
  // No DelegationManager: remote agents track tasks but never start background agents.
  const tool = createHeadlessTaskTool(
    store,
    undefined,
    getMaxTasks(execution.environment),
    () => services.get<PoPersonTimeZone>(PO_PERSON_TIME_ZONE_SERVICE)?.read()?.timeZone,
    () => {
      const applied = services
        .get<{ readApplied?(): { profileName?: string; playbookHash?: string } | undefined }>('po/profile-runtime')
        ?.readApplied?.();
      return applied?.profileName && applied.playbookHash
        ? applied.profileName + ':' + applied.playbookHash
        : undefined;
    },
  );
  let initialized: Promise<void> | undefined;
  return {
    ...tool,
    parameters: RemoteTaskParamsSchema,
    description:
      'Page active work with active, search a local day, get by ID, reviewStanding for reconciliation and track multi-step work in the Po session as a persistent task list (todo, plan, task graph). Delegating to background agents is not available here.',
    async execute(...args) {
      initialized ??= store.readAsync().then(() => undefined);
      await initialized;
      const result = await tool.execute(...args);
      // The widget reads task rows from structuredContent; the model still reads the text.
      const details = result.details;
      return typeof details === 'object' && details !== null && !Array.isArray(details)
        ? { ...result, structuredContent: details as Record<string, unknown> }
        : result;
    },
  };
});
