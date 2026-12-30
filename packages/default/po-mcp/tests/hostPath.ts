import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createNodeProxyHost } from '@agimon-ai/po-mcp-proxy/cli';

import { createConfigFiles } from '../src/services/nodeHost';

const platform = createNodePlatform();

export const { path } = platform;
export const hostFs = platform.env(process.cwd());
export const hostRuntime = {
  kind: 'node' as const,
  homeDirectory: platform.homeDirectory,
  temporaryDirectory: platform.temporaryDirectory,
};
export const configFiles = createConfigFiles(hostFs);
export const proxyHost = createNodeProxyHost();
