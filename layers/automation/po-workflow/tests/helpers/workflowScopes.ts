import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_SESSION_FILES_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb } from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';

import { serverPlugin } from '../../generated/server';
import { bindWorkflowDatabase, storagePackages } from './workflowDatabase';

export interface WorkflowSessionScopes {
  readonly host: PoServerScope;
  readonly session: PoServerScope;
  /** Installs the generated workflow plugin in the session; a notice fails the install. */
  install(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * A host scope holding po/db and a session scope beneath it served by `serverHost`, with the headless
 * host and session files bound. The plugin is installed in the session only, so it builds every root itself.
 */
export async function openWorkflowSession(options: {
  readonly serverHost: PoServerHostService;
  readonly directory: string;
  readonly agent?: PoHeadlessHostService;
  readonly db?: ReturnType<typeof createPoDb>;
  /** Binds session services before the install, such as code mode or readiness. */
  readonly bind?: (session: PoServerScope, host: PoServerScope) => Promise<void>;
}): Promise<WorkflowSessionScopes> {
  const host = await PoServerScope.open('host');
  const db = options.db ?? createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
  await bindWorkflowDatabase(host, db);
  const session = await PoServerScope.open('session', host);
  await session.serve({
    host: options.serverHost,
    platform: createNodePlatform({ homeDirectory: options.directory, temporaryDirectory: options.directory }),
  });
  if (options.agent) await session.bind(PoHeadlessHost, options.agent);
  await session.bind(PO_SESSION_FILES_CONTRACT, { temporaryDirectory: options.directory });
  await options.bind?.(session, host);
  return {
    host,
    session,
    async install() {
      const notices: string[] = [];
      const installed = await session.install(await storagePackages(serverPlugin, 'session'), {
        onNotice: (message) => notices.push(message),
      });
      if (!installed.includes(serverPlugin.name)) throw new Error(notices.join('\n') || 'Workflow did not install.');
    },
    async dispose() {
      await session.dispose();
      await host.dispose();
    },
  };
}
