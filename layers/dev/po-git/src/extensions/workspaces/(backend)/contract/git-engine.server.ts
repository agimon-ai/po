import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { GIT_ENGINE_CONTRACT } from '../../../../schemas/gitEngine';

/** The workspace root implements it through `services`. */
export default defineServiceContract(GIT_ENGINE_CONTRACT);
