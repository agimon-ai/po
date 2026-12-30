import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { contractsLayer } from './_lib/codemodeSession';

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-codemode/session',
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_PACKAGE_RESOURCE_CONTRACT, WorkspaceEngine],
  services: [contractsLayer],
});
