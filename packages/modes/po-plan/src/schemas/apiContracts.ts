import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const B = Type.Boolean();
const O = Type.Optional;
export const PlanDetailSchema = Type.Object({
  path: S,
  title: S,
  writtenAt: S,
  planId: O(S),
  content: S,
  hash: S,
  unavailable: B,
  reason: O(S),
});
const PlanModeDefinitionSchema = Type.Object({ label: S, description: O(S), brief: S });
const PlanModeLayerSchema = Type.Object({ file: S, hash: S, modes: Type.Record(S, PlanModeDefinitionSchema) });
const PlanModesViewSchema = Type.Object({
  modes: Type.Array(
    Type.Object({
      id: S,
      label: S,
      description: O(S),
      brief: S,
      scope: Type.Union([Type.Literal('global'), Type.Literal('host'), Type.Literal('workspace')]),
      overridesHost: B,
    }),
  ),
  host: PlanModeLayerSchema,
  workspace: O(PlanModeLayerSchema),
  hidden: Type.Array(S),
  error: O(S),
});
const PlanModesWriteSchema = Type.Object({ view: PlanModesViewSchema, active: B });
const json = (schema: object) => ({ required: true, contentType: 'application/json', schema });
/** Settings > Plan modes: mounted for the host and each workspace. The writes are step-up gated by the panel. */
const planModes = (
  id: string,
  method: 'GET' | 'PUT' | 'DELETE',
  description: string,
  extra: { body?: ReturnType<typeof json> } = {},
) => ({
  id: `plan.modes.${id}`,
  scope: 'host' as const,
  basePath: 'plan-modes',
  path: '/modes',
  method,
  authentication: 'owner' as const,
  description,
  responses: jsonApiResponses(method === 'GET' ? PlanModesViewSchema : PlanModesWriteSchema),
  ...extra,
});
export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: [
    {
      id: 'plan.current',
      scope: 'session',
      basePath: 'plans',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the current plan.',
      responses: jsonApiResponses(PlanDetailSchema),
    },
    {
      id: 'plan.save',
      scope: 'session',
      basePath: 'plans',
      path: '/content',
      method: 'PUT',
      authentication: 'owner',
      description: 'Save the plan if its hash has not changed.',
      body: { required: true, contentType: 'application/json', schema: Type.Object({ expectedHash: S, content: S }) },
      responses: jsonApiResponses(Type.Object({ hash: S })),
    },
    planModes('list', 'GET', 'Read the custom plan modes, with where each one comes from.'),
    planModes('save', 'PUT', 'Create or replace one custom plan mode if its file has not changed.', {
      body: json(Type.Object({ id: S, label: S, description: O(S), brief: S, expectedHash: S })),
    }),
    planModes('remove', 'DELETE', 'Remove one custom plan mode if its file has not changed.', {
      body: json(Type.Object({ id: S, expectedHash: S })),
    }),
  ],
});
export default apiContracts;
