import { getOrThrow } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import type { PoPlatform } from '../../schemas/platform';

/** The Durable Object filesystem is already isolated to its owning session. */
export async function prepareSessionDirectory(platform: PoPlatform, directory: string): Promise<string> {
  const fs = platform.env(platform.homeDirectory);
  try {
    getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    return directory;
  } finally {
    await fs.cleanup(BACKGROUND_CONTEXT);
  }
}

export async function removeSessionDirectory(platform: PoPlatform, directory: string): Promise<void> {
  const fs = platform.env(platform.homeDirectory);
  try {
    getOrThrow(await fs.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
  } finally {
    await fs.cleanup(BACKGROUND_CONTEXT);
  }
}

export async function removeSessionOutputDirectory(
  platform: PoPlatform,
  directory: string,
  _requireCanonical: boolean,
): Promise<void> {
  await removeSessionDirectory(platform, directory);
}
