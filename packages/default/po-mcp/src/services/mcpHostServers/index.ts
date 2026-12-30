import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';

import { VAULT_UNAVAILABLE } from '../../constants/mcp';
import { actionVault, writeSecrets } from '../mcpSecrets';
import { addMcpServer, listManagedMcpServers, mutateMcpServer } from '../mcpServerConfig';
import type { McpServerConfigResult } from '../mcpServerConfig/type';
import type { McpHostServers, McpHostServersOptions } from './type';

export type { McpHostServerSecrets, McpHostServers, McpHostServersOptions } from './type';

/** The parsed file, `undefined` when it does not exist, or `null` when it is not JSON. Any other read failure throws. */
async function readDocument(fs: FileSystem, filePath: string): Promise<{ document: unknown } | null> {
  const text = await readTextIfExists(fs, filePath, BACKGROUND_CONTEXT);
  if (text === undefined) return { document: undefined };
  try {
    return { document: JSON.parse(text) as unknown };
  } catch {
    return null;
  }
}

const notJson = (fileLabel: string): McpServerConfigResult<never> => ({
  ok: false,
  status: 409,
  error: `${fileLabel} isn't valid JSON, so Po left it alone.`,
});

/**
 * The personal server list over the host's own filesystem, so it runs wherever Po has a `po/fs`.
 * It is the file half of the Node settings manager's host scope: the same checks and the same
 * add, edit and remove rules, without repositories, plugins or any process to run.
 */
export function createMcpHostServers(options: McpHostServersOptions): McpHostServers {
  let writes: Promise<unknown> = Promise.resolve();
  const requireFs = () => {
    const fs = options.fs();
    if (!fs) throw new Error('MCP settings need the host filesystem.');
    return fs;
  };
  const queued = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work);
    writes = run.catch(() => undefined);
    return run;
  };
  const save = (fs: FileSystem, filePath: string, document: unknown) =>
    writeFileAtomic(fs, filePath, `${JSON.stringify(document, null, 2)}\n`, BACKGROUND_CONTEXT, options.path);
  return {
    async list(filePath, fileLabel) {
      const read = await readDocument(requireFs(), filePath);
      if (read === null) return { ok: false, status: 409, error: `${fileLabel} isn't valid JSON.` };
      return { ok: true, value: listManagedMcpServers(read.document) };
    },
    add(filePath, fileLabel, addition, secrets) {
      return queued(async (): Promise<McpServerConfigResult<undefined>> => {
        const fs = requireFs();
        const read = await readDocument(fs, filePath);
        if (read === null) return notJson(fileLabel);
        const next = addMcpServer(read.document, addition, fileLabel);
        if (!next.ok) return next;
        // Secrets go first, so the config never names one that was not stored, and a failed write undoes them.
        let rollback: ((cause?: unknown) => Promise<void>) | undefined;
        if (secrets && secrets.writes.length > 0) {
          const vault = await actionVault(options.vault(), secrets.environmentId);
          if (!vault) throw new Error(VAULT_UNAVAILABLE);
          rollback = await writeSecrets(vault, secrets.scope, secrets.writes);
        }
        try {
          await save(fs, filePath, next.value);
        } catch (error) {
          await rollback?.(error);
          throw error;
        }
        return { ok: true, value: undefined };
      });
    },
    mutate(filePath, fileLabel, name, revision, addition) {
      return queued(async (): Promise<McpServerConfigResult<'present' | 'none' | 'possible'>> => {
        const fs = requireFs();
        const read = await readDocument(fs, filePath);
        if (read === null) return notJson(fileLabel);
        const next = mutateMcpServer(read.document, name, revision, addition);
        if (!next.ok) return next;
        await save(fs, filePath, next.value);
        // A removal may expose a lower-priority definition in some repository; this host cannot see which.
        return { ok: true, value: addition ? 'none' : 'possible' };
      });
    },
  };
}
