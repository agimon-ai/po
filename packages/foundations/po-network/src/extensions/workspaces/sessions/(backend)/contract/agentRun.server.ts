import { PO_AGENT_RUN_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

/** The session root implements it through `services`. */
export default defineServiceContract(PO_AGENT_RUN_CONTRACT);
