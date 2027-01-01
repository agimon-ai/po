import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

import { snapshotMethod } from './homeTabs';

export const apiContracts = defineApiContract({
  version: 1,
  http: [],
  dynamic: [],
  sockets: [
    {
      id: 'homeTabs.snapshot',
      scope: 'host',
      service: snapshotMethod.service,
      member: snapshotMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Read the Home tabs and widgets that assistants filled, for the host owner.',
      input: snapshotMethod.input,
      output: snapshotMethod.output,
    },
  ],
});
export default apiContracts;
