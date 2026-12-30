import * as os from 'node:os';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import type { DiscoveryIo } from '../../src/services/agentProjectRoot';
import { testPath } from './testPath';

/** The session files a Node host injects, read at call time so a test's HOME override applies. */
export function nodeDiscoveryIo(
  environment: Readonly<Record<string, string | undefined>> = { ...process.env },
): DiscoveryIo {
  const homeDirectory = environment.HOME ?? os.tmpdir();
  return {
    path: testPath,
    fs: createNodePlatform().env(homeDirectory),
    context: BACKGROUND_CONTEXT,
    environment,
    homeDirectory,
    temporaryDirectory: os.tmpdir(),
    configDirName: '.pi',
  };
}
