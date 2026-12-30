import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { GatewayCatalogSchema, GatewaySettingsSchema, SharingWriteSchema } from './gateway';

export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: [
    {
      id: 'gateway.settings',
      scope: 'host',
      basePath: 'gateway',
      path: '/settings',
      method: 'GET',
      authentication: 'owner',
      description: 'Read local sharing consent and lender reachability.',
      responses: jsonApiResponses(GatewaySettingsSchema),
    },
    {
      id: 'gateway.share',
      scope: 'host',
      basePath: 'gateway',
      path: '/providers/:id',
      method: 'PUT',
      authentication: 'owner',
      description: 'Change sharing on this computer only. Requires host-admitted local locality.',
      body: { required: true, contentType: 'application/json', schema: SharingWriteSchema },
      responses: jsonApiResponses(Type.Object({ ok: Type.Boolean() })),
    },
    {
      id: 'gateway.catalog',
      scope: 'host',
      basePath: 'gateway',
      path: '/catalog',
      method: 'GET',
      authentication: 'none',
      description: 'List consented text models. Requires a fresh same-owner host proof verified by this route.',
      responses: jsonApiResponses(GatewayCatalogSchema),
    },
    {
      id: 'gateway.calls',
      scope: 'host',
      basePath: 'gateway',
      path: '/calls',
      method: 'POST',
      authentication: 'none',
      description: 'Stream encoded model events. Requires a fresh same-owner host proof and provider consent.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object(
          {
            provider: Type.String({ minLength: 1, maxLength: 512 }),
            model: Type.String({ minLength: 1, maxLength: 512 }),
            context: Type.Object(
              {
                messages: Type.Array(Type.Unknown()),
                systemPrompt: Type.Optional(Type.String()),
                tools: Type.Optional(Type.Array(Type.Unknown())),
              },
              { additionalProperties: false },
            ),
            options: Type.Record(Type.String(), Type.Unknown()),
          },
          { additionalProperties: false },
        ),
      },
      responses: {
        '200': {
          description: 'Encoded model events, one JSON value per line.',
          contentType: 'application/x-ndjson',
          schema: Type.String(),
        },
      },
    },
  ],
});
export default apiContracts;
