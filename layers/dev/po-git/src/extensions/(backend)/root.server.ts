import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_PROCESS_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

/** Host capabilities shared by the Git API and both live channels. */
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-git/host',
  exclusive: false,
  inject: [PO_FS_CONTRACT, PO_HOST_PROCESS_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
});
