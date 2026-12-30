import { PO_WEB_SEARCH_CONTRACT } from '@agimon-ai/po-core/headless';
import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

/** The session root implements it through `services`. */
export default defineServiceContract(PO_WEB_SEARCH_CONTRACT);
