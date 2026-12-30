import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { ARTIFACTS_CONTRACT } from '../../../schemas/artifactsContract';

/** The host root implements it through `services`. */
export default defineServiceContract(ARTIFACTS_CONTRACT);
