import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { PoSqliteContractService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

export interface SessionMcpActivityHost {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly sqlite: PoSqliteContractService;
}

export async function openActivityDatabase(stateDir: string, host: SessionMcpActivityHost) {
  getOrThrow(await host.fs.createDir(stateDir, { recursive: true }, BACKGROUND_CONTEXT));
  if (host.fs.setMode) getOrThrow(await host.fs.setMode(stateDir, DIRECTORY_MODE, BACKGROUND_CONTEXT));
  const file = host.path.join(stateDir, 'session-mcp.sqlite');
  const existing = await host.fs.exists(file, BACKGROUND_CONTEXT);
  if (!existing.ok || !existing.value) {
    getOrThrow(await host.fs.writeFile(file, '', BACKGROUND_CONTEXT));
    if (host.fs.setMode) getOrThrow(await host.fs.setMode(file, FILE_MODE, BACKGROUND_CONTEXT));
  }
  return host.sqlite.open(file, BACKGROUND_CONTEXT);
}
