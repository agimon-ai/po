import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const O = Type.Optional;
const origins = Type.Union(['builtin', 'plugin', 'host', 'personal', 'workspace'].map((value) => Type.Literal(value)));
const scopes = Type.Union(['host', 'personal', 'workspace'].map((value) => Type.Literal(value)));
const templateKinds = Type.Union([Type.Literal('boilerplate'), Type.Literal('feature')]);
const removeOutcomes = Type.Union(['active', 'off', 'none'].map((value) => Type.Literal(value)));
const ConflictSchema = Type.Object({
  kind: templateKinds,
  name: S,
  reason: Type.Union(
    [
      'duplicate_equal_rank',
      'plugin_cannot_replace',
      'replaces_target_mismatch',
      'replaces_target_absent',
      'replaces_unadmitted',
      'unmarked_collision',
    ].map((value) => Type.Literal(value)),
  ),
  competing: Type.Array(Type.Object({ sourceId: S, origin: origins, owner: O(S) })),
});
const LayerSchema = Type.Object({
  sourceId: S,
  origin: origins,
  owner: O(S),
  path: O(S),
  mode: Type.Union(['base', 'replace-set', 'extend'].map((value) => Type.Literal(value))),
  enabled: Type.Boolean(),
  hostEnabled: O(Type.Boolean()),
  templates: Type.Array(S),
  error: O(S),
  errorCode: O(S),
  recoveryAction: O(S),
  conflicts: O(Type.Array(ConflictSchema)),
});
const SetsSchema = Type.Object({
  scope: scopes,
  host: O(Type.Union([Type.Literal('computer'), Type.Literal('org')])),
  personal: O(Type.Boolean()),
  sets: Type.Array(
    Type.Object({
      id: S,
      label: S,
      description: S,
      origin: origins,
      owner: O(S),
      path: O(S),
      enabled: Type.Boolean(),
      hostEnabled: O(Type.Boolean()),
      overrides: O(origins),
      templates: Type.Array(
        Type.Object({
          name: S,
          kind: templateKinds,
          description: S,
          variablesSchema: Type.Record(S, Type.Unknown()),
          patterns: O(Type.Array(S)),
          destinations: O(
            Type.Array(Type.Union(['workspace', 'artifact', 'space'].map((value) => Type.Literal(value)))),
          ),
          fileCount: Type.Number(),
          sourceId: O(S),
          origin: O(origins),
          owner: O(S),
          replaces: O(Type.Object({ origin: origins, sourceId: S, owner: O(S) })),
        }),
      ),
      files: O(Type.Array(S)),
      error: O(S),
      layers: O(Type.Array(LayerSchema)),
      conflicts: O(Type.Array(ConflictSchema)),
      extends: O(S),
    }),
  ),
});
const refused = {
  '400': { description: 'The request is malformed.' },
  '409': { description: 'The change was refused.' },
};

type HttpContract = Parameters<typeof defineApiContract>[0]['http'][number];

/**
 * The Templates settings pages: the host mount changes host sets, and the caller's own where the host gives
 * them a level; a workspace mount changes its repository's.
 */
export const apiContracts = defineApiContract({
  version: 1,
  http: (['host', 'workspace'] as const).flatMap((scope): HttpContract[] => [
    {
      id: 'scaffold.sets',
      scope,
      basePath: 'scaffolds',
      path: '/sets',
      method: 'GET',
      authentication: 'owner',
      description: 'List every template set visible here and whether agents may use it.',
      responses: { ...jsonApiResponses(SetsSchema), '409': refused['409'] },
    },
    {
      id: 'scaffold.sets.enabled',
      scope,
      basePath: 'scaffolds',
      path: '/sets/enabled',
      method: 'PUT',
      authentication: 'owner',
      description: "Turn one template set on or off for agents at this mount's scope, or at the caller's own.",
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ id: S, enabled: Type.Boolean(), scope: O(scopes) }),
      },
      responses: { ...jsonApiResponses(SetsSchema), ...refused },
    },
    {
      id: 'scaffold.sets.remove',
      scope,
      basePath: 'scaffolds',
      path: '/sets',
      method: 'DELETE',
      authentication: 'owner',
      description: "Remove one template set saved at this mount's scope, or at the caller's own.",
      parameters: [
        { name: 'id', in: 'query' as const, required: true, schema: S },
        { name: 'scope', in: 'query' as const, required: false, schema: scopes },
        { name: 'baseline', in: 'query' as const, required: true, schema: S },
      ],
      responses: { ...jsonApiResponses(SetsSchema), ...refused },
    },
    {
      id: 'scaffold.sets.removal',
      scope,
      basePath: 'scaffolds',
      path: '/sets/removal',
      method: 'GET',
      authentication: 'owner',
      description: 'Say what removing one template set would change, and the baseline to remove it with.',
      parameters: [
        { name: 'id', in: 'query' as const, required: true, schema: S },
        { name: 'scope', in: 'query' as const, required: false, schema: scopes },
      ],
      responses: {
        ...jsonApiResponses(
          Type.Object({
            outcome: removeOutcomes,
            activeAfter: Type.Union([origins, Type.Null()]),
            files: Type.Array(S),
            baseline: Type.Object({ target: S, digest: S, impact: S }),
            templateOutcomes: O(
              Type.Array(
                Type.Object({
                  kind: templateKinds,
                  name: S,
                  activeAfter: Type.Union([origins, Type.Null()]),
                  outcome: removeOutcomes,
                }),
              ),
            ),
          }),
        ),
        ...refused,
      },
    },
  ]),
  sockets: [],
  dynamic: [],
});
export default apiContracts;
