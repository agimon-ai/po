import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createRemoteAccessStoreAsync, createDevProxyStoreAsync, defaultRemoteStateDir } from '@agimon-ai/po-remote';

import { cliHost } from '../../src/bin/hostBootstrap';
export async function remoteStores(home: string) {
  const files = cliHost.files(home);
  const options = { path: cliHost.path, stateDir: defaultRemoteStateDir(cliHost.path, home, {}) };
  return {
    remoteAccessStore: await createRemoteAccessStoreAsync(files, options, BACKGROUND_CONTEXT),
    devProxyStore: await createDevProxyStoreAsync(files, options, BACKGROUND_CONTEXT),
  };
}
