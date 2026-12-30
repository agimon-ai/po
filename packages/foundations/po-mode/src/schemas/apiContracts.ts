import {
  ApiErrorSchema,
  defineApiContract,
  SessionPickRequestId,
  SessionPickResponse,
  jsonApiResponses,
} from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { ModeActivationSchema, ModeConditionSchema } from './mode';

export const ModeProjectionSchema = Type.Object({
  version: Type.Literal(1),
  revision: Type.Number(),
  modes: Type.Array(
    Type.Object({
      id: Type.String(),
      label: Type.String(),
      description: Type.String(),
      order: Type.Number(),
      activation: ModeActivationSchema,
      condition: ModeConditionSchema,
      detail: Type.Optional(Type.String()),
      actions: Type.Array(
        Type.Object({
          id: Type.String(),
          label: Type.String(),
          description: Type.String(),
          transition: Type.Optional(Type.Union([Type.Literal('activate'), Type.Literal('deactivate')])),
          enabled: Type.Boolean(),
          disabledReason: Type.Optional(Type.String()),
          needsInput: Type.Boolean(),
        }),
      ),
    }),
  ),
});

export const ModePickSchema = Type.Object(
  {
    requestId: SessionPickRequestId,
    mode: Type.String({ minLength: 1, maxLength: 200 }),
    action: Type.Union([Type.Literal('activate'), Type.Literal('deactivate')]),
  },
  { additionalProperties: false },
);

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'modes.current',
      scope: 'session',
      basePath: 'modes',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the current headless mode projection.',
      responses: jsonApiResponses(ModeProjectionSchema),
    },
    {
      id: 'modes.action',
      scope: 'session',
      basePath: 'modes',
      path: '/action',
      method: 'POST',
      authentication: 'owner',
      description:
        'Run one argument-free mode action, such as activate or deactivate, and return the applied projection with a switch ID if pending.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({ mode: Type.String({ maxLength: 200 }), action: Type.String({ maxLength: 200 }) }),
      },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            ...ModeProjectionSchema.properties,
            status: Type.Optional(Type.Literal('accepted')),
            id: Type.Optional(Type.String()),
          }),
        ),
        '504': { description: 'Mode action timed out', schema: ApiErrorSchema },
      },
    },

    {
      id: 'modes.pick',
      scope: 'session',
      basePath: 'modes',
      path: '/pick',
      method: 'POST',
      authentication: 'owner',
      description: 'Submit a correlated session selection.',
      body: { required: true, contentType: 'application/json', schema: ModePickSchema },
      responses: jsonApiResponses(SessionPickResponse),
    },
  ],
  sockets: [],
  dynamic: [],
});
