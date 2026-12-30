import type { FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

const DIRECTORY_MODE = 0o700;

export interface TemporaryStateHost {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly temporaryDirectory: string;
}

export async function createTemporaryState(host: TemporaryStateHost): Promise<string> {
  const directory = host.path.join(host.temporaryDirectory, `po-session-mcp-${crypto.randomUUID()}`);
  getOrThrow(await host.fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
  if (host.fs.setMode) getOrThrow(await host.fs.setMode(directory, DIRECTORY_MODE, BACKGROUND_CONTEXT));
  return directory;
}

export async function removeTemporaryState(host: TemporaryStateHost, directory: string): Promise<void> {
  await host.fs.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT);
}
