import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const Text = Type.String();
const Optional = Type.Optional;
const Strings = Type.Array(Text);
const NullableText = Type.Union([Text, Type.Null()]);
const Scope = Type.Union([Type.Literal('host'), Type.Literal('repository')]);
const RequestScope = Type.Union([Type.Literal('host'), Type.Literal('repository')]);
const Origin = Type.Union([Type.Literal('host'), Type.Literal('repository'), Type.Literal('default')]);
export const SettingsConfigSchema = Type.Object({
  repoRoot: Text,
  hashes: Type.Object({ host: Text, repository: Text }),
  values: Type.Record(
    Text,
    Type.Object({
      value: Optional(Text),
      origin: Origin,
      scope: Type.Union([Scope, Type.Literal('both')]),
    }),
  ),
});
const SettingsEditSchema = Type.Object({ keyPath: Strings, value: Type.Union([Text, Type.Number(), Type.Null()]) });
export const SettingsWriteSchema = Type.Union([
  Type.Object({ repoRoot: Text, scope: RequestScope, ...SettingsEditSchema.properties, expectedHash: Text }),
  Type.Object({
    repoRoot: Text,
    scope: RequestScope,
    edits: Type.Array(SettingsEditSchema, { minItems: 1, maxItems: 100 }),
    expectedHash: Text,
  }),
]);

const Repository = Type.Object({ id: Text, name: Text, path: Text, active: Type.Boolean() });
const Catalog = Type.Array(
  Type.Object({ name: Text, description: Optional(Text), expandsTo: Optional(Strings), layers: Optional(Strings) }),
);
const SelectionText = Type.Object({ effective: Optional(Text), repository: Optional(Text), origin: Origin });
const SelectionStrings = Type.Object({ effective: Optional(Strings), repository: Optional(Strings), origin: Origin });
export const RepositorySettingsSchema = Type.Object({
  repository: Repository,
  hash: Text,
  catalogs: Type.Object({ presets: Catalog, domains: Catalog, profiles: Catalog }),
  selection: Type.Object({ preset: SelectionText, domains: SelectionStrings, profile: SelectionText }),
});
export const RepositorySelectionWriteSchema = Type.Object({
  repositoryId: Text,
  expectedHash: Text,
  changes: Type.Object({
    preset: Optional(NullableText),
    domains: Optional(Type.Union([Strings, Type.Null()])),
    profile: Optional(NullableText),
  }),
});
const Images = Type.Object({
  autoResize: Type.Boolean(),
  maxDimension: Type.Number(),
  minDimension: Type.Number(),
  maxAllowedDimension: Type.Number(),
});
const http: PoHttpContract[] = (['host', 'workspace'] as const).flatMap((scope) => {
  const common = { scope, basePath: 'settings', authentication: 'owner' as const };
  return [
    {
      ...common,
      id: 'config',
      path: '/',
      method: 'GET',
      description: 'Read selected settings keys and file hashes.',
      parameters: [
        { name: 'key', in: 'query', required: false, schema: Strings },
        { name: 'keyPath', in: 'query', required: false, schema: Strings },
      ],
      responses: jsonApiResponses(SettingsConfigSchema),
    },
    {
      ...common,
      id: 'value',
      path: '/value',
      method: 'PUT',
      description: 'Write a setting with an optimistic file hash.',
      body: { contentType: 'application/json', required: true, schema: SettingsWriteSchema },
      responses: jsonApiResponses(SettingsConfigSchema),
    },
    {
      ...common,
      id: 'repositories',
      path: '/repositories',
      method: 'GET',
      description: 'List admitted repositories.',
      responses: jsonApiResponses(Type.Object({ repositories: Type.Array(Repository) })),
    },
    {
      ...common,
      id: 'repository',
      path: '/repository',
      method: 'GET',
      description: 'Read the mounted workspace catalog and selection.',
      availability: 'Requires a workspace mount; host returns 404.',
      responses: jsonApiResponses(RepositorySettingsSchema),
    },
    {
      ...common,
      id: 'selection',
      path: '/repository/selection',
      method: 'PUT',
      description: 'Update the mounted workspace selection.',
      availability: 'Requires a workspace mount; host returns 404.',
      body: { contentType: 'application/json', required: true, schema: RepositorySelectionWriteSchema },
      responses: jsonApiResponses(RepositorySettingsSchema),
    },
    ...(scope === 'host'
      ? [
          {
            ...common,
            id: 'images.get',
            path: '/images',
            method: 'GET' as const,
            description: 'Read image resizing limits.',
            responses: jsonApiResponses(Images),
          },
          {
            ...common,
            id: 'images.put',
            path: '/images',
            method: 'PUT' as const,
            description: 'Update image resizing settings; dimensions are clamped.',
            body: {
              contentType: 'application/json',
              required: true,
              schema: Type.Object({ autoResize: Optional(Type.Boolean()), maxDimension: Optional(Type.Number()) }),
            },
            responses: jsonApiResponses(Images),
          },
        ]
      : []),
  ] satisfies PoHttpContract[];
});
export const apiContracts = defineApiContract({ version: 1, http, sockets: [], dynamic: [] });
export default apiContracts;
