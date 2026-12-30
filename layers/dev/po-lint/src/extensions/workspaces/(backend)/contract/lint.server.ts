import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { LINT_STATE_CONTRACT } from '../../../../schemas/contracts';

/** The workspace root implements it through `services`. */
export default defineServiceContract(LINT_STATE_CONTRACT);
