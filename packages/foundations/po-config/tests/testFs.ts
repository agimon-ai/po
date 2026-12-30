import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
export const testFs = createNodePlatform().env(process.cwd());
export const ioContext = BACKGROUND_CONTEXT;
