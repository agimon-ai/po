import { defineApiContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { homeBlockerMethods } from './homeBlocker';

export const apiContracts = defineApiContract({
  version: 1,
  http: [],
  dynamic: [],
  sockets: [
    ...Object.values(homeBlockerMethods).map((method) => ({
      id: `blockers.${method.method}`,
      scope: 'host' as const,
      service: method.service,
      member: method.method,
      kind: 'method' as const,
      direction: 'client-to-server' as const,
      description: `Home blocker ${method.method} through the host service.`,
      input: method.input,
      output: method.output,
    })),
    {
      id: 'blockers.channel',
      scope: 'host',
      service: 'po.hub',
      member: 'blockers',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Notify clients that the session blocker projection changed.',
      input: Type.Object({}, { additionalProperties: false }),
    },
  ],
});
export default apiContracts;
