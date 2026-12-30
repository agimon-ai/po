import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const level = Type.Union([Type.Literal('host'), Type.Literal('workspace'), Type.Literal('session')]);
const scope = Type.Object({ id: Type.String(), level });
const nullableString = Type.Union([Type.String(), Type.Null()]);
const owner = Type.Object({
  kind: Type.Union([Type.Literal('host'), Type.Literal('package'), Type.Literal('unknown')]),
  packageName: nullableString,
  origin: Type.Union([Type.Literal('po'), Type.Literal('personal'), Type.Literal('unknown')]),
});
const kind = Type.Union([Type.Literal('data'), Type.Literal('component')]);
const placement = Type.Union([Type.Literal('verified'), Type.Literal('unverified')]);
const web = Type.Object({
  version: Type.Literal(1),
  slots: Type.Array(
    Type.Object({
      name: Type.String(),
      scope: level,
      description: Type.Optional(Type.String()),
      parent: Type.Optional(Type.String()),
      kind,
    }),
  ),
  fills: Type.Array(Type.Object({ id: Type.String(), slot: nullableString, scope: level, placement })),
  diagnostics: Type.Array(Type.String()),
});
const base = { scope, scopes: Type.Array(scope), diagnostics: Type.Array(Type.String()) };
const services = Type.Object({
  ...base,
  packages: Type.Array(Type.Object({ scope, owner, web: Type.Union([web, Type.Null()]) })),
  clientPackages: Type.Optional(Type.Array(Type.Object({ scope, owner, web: Type.Union([web, Type.Null()]) }))),
  services: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      scope,
      visibleFrom: scope,
      owner,
      public: Type.Boolean(),
      description: nullableString,
    }),
  ),
  consumers: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), scope, owner })),
  edges: Type.Array(
    Type.Object({
      consumer: Type.String(),
      service: nullableString,
      name: Type.String(),
      status: Type.Union([Type.Literal('resolved'), Type.Literal('waiting')]),
    }),
  ),
});
const slots = Type.Object({
  ...base,
  slots: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      scope,
      owner,
      description: nullableString,
      parent: nullableString,
      kind,
    }),
  ),
  fills: Type.Array(Type.Object({ id: Type.String(), slot: nullableString, scope, owner, placement })),
});
export const brainSimulationSchema = Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false });

export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: [
    ...(['workspace', 'session'] as const).flatMap((scope) => [
      {
        id: `brain.${scope}.simulation`,
        scope,
        basePath: 'brain',
        path: '/simulation',
        method: 'GET' as const,
        authentication: 'owner' as const,
        description: 'Read this exact scope simulation toggle.',
        responses: jsonApiResponses(brainSimulationSchema),
      },
      {
        id: `brain.${scope}.setSimulation`,
        scope,
        basePath: 'brain',
        path: '/simulation',
        method: 'PUT' as const,
        authentication: 'owner' as const,
        description: 'Set this exact scope simulation toggle without persistence or inheritance.',
        body: { required: true, contentType: 'application/json' as const, schema: brainSimulationSchema },
        responses: jsonApiResponses(brainSimulationSchema),
      },
    ]),
    ...(['host', 'workspace', 'session'] as const).flatMap((scope) => [
      {
        id: `brain.${scope}.services`,
        scope,
        basePath: 'brain',
        path: '/services',
        method: 'GET' as const,
        authentication: 'owner' as const,
        description: 'Read this exact scope and its ancestry service graph.',
        responses: jsonApiResponses(services),
      },
      {
        id: `brain.${scope}.slots`,
        scope,
        basePath: 'brain',
        path: '/slots',
        method: 'GET' as const,
        authentication: 'owner' as const,
        description:
          'Read host slots and metadata from this exact admitted browser mount and its ancestry, with explicit coverage diagnostics for older hosts.',
        responses: jsonApiResponses(slots),
      },
    ]),
  ],
});
export default apiContracts;
