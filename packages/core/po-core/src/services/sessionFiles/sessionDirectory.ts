import type { PoPlatform } from '../../schemas/platform';

// The Node host binds the UID, mode and symlink checks; a platform without them cannot protect session files.
function driver(platform: PoPlatform) {
  if (platform.sessionDirectories === undefined)
    throw new Error('This host cannot protect session temporary directories.');
  return platform.sessionDirectories;
}

export async function prepareSessionDirectory(platform: PoPlatform, directory: string): Promise<string> {
  return driver(platform).prepare(platform.temporaryDirectory!, directory);
}

/** Remove only an existing session temp tree, never creating missing cleanup targets. */
export async function removeSessionDirectory(platform: PoPlatform, directory: string): Promise<void> {
  await driver(platform).remove(platform.temporaryDirectory!, directory);
}

/** Persistent output roots may contain symlinks as files, but the owned root and parent must not redirect removal. */
export async function removeSessionOutputDirectory(
  platform: PoPlatform,
  directory: string,
  requireCanonical: boolean,
): Promise<void> {
  await driver(platform).removeOutput(directory, requireCanonical);
}
