import { createNodePlatform } from '@agimon-ai/po-host-node';

const platform = createNodePlatform();

export const hostPaths = platform.path;
export const createHostFs = (cwd: string) => platform.env(cwd);
