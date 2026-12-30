import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { sendToSessionMethod } from './sendToSession';

/** The endpoint validates its own HMAC peer credential because tunnel device authentication is intentionally bypassed. */
const http: PoHttpContract[] = [
  {
    id: 'peer-inbox',
    scope: 'host',
    basePath: 'session-peer',
    method: 'POST',
    path: '/inbox',
    authentication: 'none',
    description:
      'Accept an HMAC-authenticated durable Session delivery envelope from an explicitly configured tunnel peer.',
    body: { contentType: 'application/json', required: true, schema: Type.Unknown() },
    responses: jsonApiResponses(Type.Object({ accepted: Type.Boolean(), state: Type.String() })),
  },
];

export const apiContracts = defineApiContract({
  version: 1,
  http,
  sockets: [
    {
      id: 'sessions.sendToSession',
      scope: 'host',
      service: sendToSessionMethod.service,
      member: sendToSessionMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: "Steer the person's text into another live session, shown there as from them.",
      input: sendToSessionMethod.input,
      output: sendToSessionMethod.output,
    },
  ],
  dynamic: [],
});
export default apiContracts;
