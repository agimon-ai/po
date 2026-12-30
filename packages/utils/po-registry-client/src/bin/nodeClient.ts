import { constants, lstat, open } from 'node:fs/promises';
import path from 'node:path';

import { createRegistryClient, type RegistryClient, type RegistryClientOptions } from '../client';

export type NodeRegistryClientOptions = Pick<RegistryClientOptions, 'homeDirectory' | 'environment' | 'timeoutMs'> & {
  fetch?: typeof fetch;
};
async function readPrivateFile(file: string) {
  const dir = await lstat(path.dirname(file));
  if (!dir.isDirectory() || dir.mode & 0o022 || dir.uid !== process.getuid?.())
    throw new Error('Unsafe server directory.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || (stat.mode & 0o777) !== 0o600 || stat.size > 4096)
      throw new Error('Unsafe host control descriptor.');
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}
export function createNodeRegistryClient(options: NodeRegistryClientOptions): RegistryClient {
  if (!path.isAbsolute(options.homeDirectory)) throw new TypeError('An absolute admitted home directory is required.');
  return createRegistryClient({ ...options, path, readPrivateFile, fetch: options.fetch ?? globalThis.fetch });
}
