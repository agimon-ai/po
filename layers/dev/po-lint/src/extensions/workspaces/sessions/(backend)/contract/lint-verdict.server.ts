import { PO_LINT_VERDICT_CONTRACT } from '@agimon-ai/po-core/lintVerdict';
import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

/** The session root implements it through `services`. */
export default defineServiceContract(PO_LINT_VERDICT_CONTRACT);
