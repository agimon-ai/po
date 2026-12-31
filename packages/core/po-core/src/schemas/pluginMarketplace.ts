import { RecordFromPattern, StringKey, Type, type Static } from 'typebox';

import type { PoHttpContract } from './apiContracts';
import { jsonApiResponses } from './httpApiContracts';

export const PluginInstallRequestSchema = Type.Object(
  {
    layer: Type.String({ minLength: 1 }),
    scope: Type.String({ pattern: '^(host|workspace:[^/]+)$' }),
    name: Type.String(),
    expectedHash: Type.String(),
    expectedHostHash: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type PluginInstallRequest = Static<typeof PluginInstallRequestSchema>;

export const PluginInstallOperationSchema = Type.Object({
  id: Type.String(),
  layer: Type.String(),
  state: Type.Union([
    Type.Literal('queued'),
    Type.Literal('installing'),
    Type.Literal('verifying'),
    Type.Literal('committing'),
    Type.Literal('reconciling'),
    Type.Literal('succeeded'),
    Type.Literal('failed'),
    Type.Literal('cancelled'),
  ]),
  membershipCommitted: Type.Boolean(),
  error: Type.Optional(Type.String()),
  conflict: Type.Optional(Type.Literal(true)),
  clash: Type.Optional(
    Type.Object({ preset: Type.String(), installedVersion: Type.String(), wantedVersion: Type.String() }),
  ),
  rollbackError: Type.Optional(Type.String()),
});
export type PluginInstallOperation = Static<typeof PluginInstallOperationSchema>;

const PackageTierSchema = Type.Union([
  Type.Literal('core'),
  Type.Literal('foundation'),
  Type.Literal('default'),
  Type.Literal('mode'),
  Type.Literal('plugin'),
]);

const metadataText = Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^<>\\x00-\\x1f\\x7f-\\x9f]+$' });
const contribution = { packageName: metadataText, name: metadataText };

export const PluginMarketplaceCatalogSchema = Type.Object({
  packageTiers: Type.Optional(RecordFromPattern(StringKey, PackageTierSchema)),
  supportedScopes: Type.Optional(Type.Array(Type.Union([Type.Literal('host'), Type.Literal('workspace')]))),
  layers: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      description: Type.String(),
      category: Type.String(),
      icon: Type.String(),
      logo: Type.Optional(Type.String()),
      developer: Type.Optional(metadataText),
      requirements: Type.Optional(Type.Array(metadataText, { maxItems: 64 })),
      tools: Type.Optional(
        Type.Array(
          Type.Object({
            ...contribution,
            kind: Type.Union([Type.Literal('tool'), Type.Literal('namespace')]),
            description: Type.Optional(metadataText),
            operations: Type.Optional(
              Type.Array(Type.Object({ name: metadataText, description: metadataText }), { maxItems: 256 }),
            ),
            members: Type.Optional(Type.Array(metadataText, { maxItems: 256 })),
          }),
          { maxItems: 256 },
        ),
      ),
      skills: Type.Optional(Type.Array(Type.Object({ ...contribution, description: metadataText }), { maxItems: 256 })),
      publisher: Type.String(),
      tier: PackageTierSchema,
      packages: Type.Array(Type.String()),
      /** Host base catalog before marketplace merging. A display hint, not install authority. */
      baseCatalog: Type.Optional(Type.Literal(true)),
      installable: Type.Boolean(),
      installed: Type.Boolean(),
      version: Type.Optional(Type.String()),
    }),
  ),
});
export type PluginMarketplaceCatalog = Static<typeof PluginMarketplaceCatalogSchema>;

export const pluginMarketplaceHttpContracts: PoHttpContract[] = [
  {
    id: 'marketplace.catalog',
    scope: 'host',
    basePath: 'marketplace',
    path: '/catalog',
    method: 'GET',
    description: 'Read curated layers and runtime availability without exposing install targets.',
    authentication: 'owner',
    responses: jsonApiResponses(PluginMarketplaceCatalogSchema),
  },
  {
    id: 'marketplace.install',
    scope: 'host',
    basePath: 'marketplace',
    path: '/installs',
    method: 'POST',
    description: 'Install a server-curated layer and commit its preset membership.',
    authentication: 'owner',
    body: { contentType: 'application/json', required: true, schema: PluginInstallRequestSchema },
    responses: jsonApiResponses(PluginInstallOperationSchema, 202),
  },
  ...(['GET', 'DELETE'] as const).map((method): PoHttpContract => ({
    id: method === 'GET' ? 'marketplace.status' : 'marketplace.cancel',
    scope: 'host',
    basePath: 'marketplace',
    path: '/installs/{id}',
    method,
    authentication: 'owner',
    description: method === 'GET' ? 'Read an install result.' : 'Cancel before membership is committed.',
    parameters: [{ name: 'id', in: 'path', required: true, schema: Type.String() }],
    responses: jsonApiResponses(PluginInstallOperationSchema),
  })),
];
