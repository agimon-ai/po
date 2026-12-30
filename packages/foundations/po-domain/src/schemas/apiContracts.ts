import {
  defineApiContract,
  SessionPickRequestId,
  SessionPickResponse,
  SessionPickOptions,
  jsonApiResponses,
  type PoHttpContract,
} from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const Name = Type.String({ minLength: 1, maxLength: 200 });
const O = Type.Optional;

const PluginOrigin = Type.Union([
  Type.Object({ kind: Type.Literal('uploaded') }),
  Type.Object({ kind: Type.Literal('marketplace'), marketplace: Type.String() }),
  Type.Object({ kind: Type.Literal('folder'), path: Type.String() }),
  Type.Object({ kind: Type.Literal('remote'), source: Type.String() }),
]);
const MarketplacePin = Type.Object({ origin: Name, package: Name, version: Name, integrity: Name });
const PluginSummary = Type.Object({
  name: Name,
  version: O(Type.String()),
  installed: O(MarketplacePin),
  update: O(MarketplacePin),
  description: O(Type.String()),
  origin: PluginOrigin,
  skills: Type.Array(Type.String()),
  mcpServers: Type.Array(Type.String()),
  hooks: Type.Integer({ minimum: 0 }),
  domains: Type.Array(Type.String()),
  enabled: Type.Boolean(),
  deletable: Type.Boolean(),
  missing: O(Type.Boolean()),
});
const SettingsView = Type.Object({
  domains: Type.Array(Type.Object({ name: Name, description: O(Type.String()), plugins: Type.Array(Type.String()) })),
  plugins: Type.Array(PluginSummary),
});
const UploadPreview = Type.Object({ plugin: PluginSummary, destination: Type.String() });

const json = (schema: object) => ({ required: true, contentType: 'application/json', schema });
const zip = { required: true, contentType: 'application/zip', schema: Type.String({ format: 'binary' }) };

/** Settings > Plugins: one global mount, every write step-up gated by the panel. */
const pluginSettings = (
  id: string,
  method: PoHttpContract['method'],
  path: string,
  description: string,
  extra: Partial<PoHttpContract> = {},
): PoHttpContract => ({
  id: `domains.plugins.${id}`,
  scope: 'host',
  basePath: 'plugin-settings',
  path,
  method,
  authentication: 'owner',
  description,
  responses: jsonApiResponses(SettingsView),
  ...extra,
});

export const DomainPickSchema = Type.Object(
  {
    requestId: SessionPickRequestId,
    domains: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 128, uniqueItems: true }),
  },
  { additionalProperties: false },
);

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'domains.current',
      scope: 'session',
      basePath: 'domains',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the current session selection.',
      responses: jsonApiResponses(Type.Object({ domains: Type.Array(Type.String()) })),
    },
    {
      id: 'domains.options',
      scope: 'session',
      basePath: 'domains',
      path: '/options',
      method: 'GET',
      authentication: 'owner',
      description: 'Read available session choices.',

      responses: jsonApiResponses(SessionPickOptions),
    },
    {
      id: 'domains.pick',
      scope: 'session',
      basePath: 'domains',
      path: '/pick',
      method: 'POST',
      authentication: 'owner',
      description: 'Submit a correlated session selection.',
      body: { required: true, contentType: 'application/json', schema: DomainPickSchema },
      responses: jsonApiResponses(SessionPickResponse),
    },
    pluginSettings('view', 'GET', '/view', 'Read your domains and every plugin your personal catalog knows.'),
    pluginSettings('toggle', 'POST', '/toggle', 'Turn a plugin on or off.', {
      body: json(Type.Object({ plugin: Name, enabled: Type.Boolean() })),
    }),
    pluginSettings(
      'update',
      'POST',
      '/update',
      'Confirm and verify an exact marketplace update without enabling the plugin.',
      {
        body: json(Type.Object({ plugin: Name, expected: MarketplacePin })),
      },
    ),
    pluginSettings('domain.add', 'POST', '/domain-plugins', 'Add plugins to one of your domains.', {
      body: json(Type.Object({ domain: Name, plugins: Type.Array(Name, { minItems: 1, maxItems: 200 }) })),
    }),
    pluginSettings('domain.remove', 'DELETE', '/domain-plugins', 'Take a plugin out of one of your domains.', {
      body: json(Type.Object({ domain: Name, plugin: Name })),
    }),
    pluginSettings('domains.create', 'POST', '/domains', 'Create a domain in your domains.yaml.', {
      body: json(Type.Object({ name: Name, description: O(Type.String({ maxLength: 500 })) })),
    }),
    pluginSettings('domains.delete', 'DELETE', '/domains', 'Delete a domain from your domains.yaml.', {
      body: json(Type.Object({ name: Name })),
    }),
    pluginSettings('delete', 'DELETE', '/plugins', 'Delete a plugin uploaded here.', {
      body: json(Type.Object({ plugin: Name })),
    }),
    pluginSettings('upload.preview', 'POST', '/uploads/preview', 'Read a zipped plugin and say what it holds.', {
      body: zip,
      responses: jsonApiResponses(UploadPreview),
    }),
    pluginSettings('upload.install', 'POST', '/uploads', 'Install a zipped plugin into ~/.po/plugins.', {
      body: zip,
      parameters: [
        { name: 'domains', in: 'query', required: false, schema: Type.String() },
        { name: 'newDomain', in: 'query', required: false, schema: Type.String() },
      ],
    }),
  ],
  sockets: [],
  dynamic: [],
});
export default apiContracts;
