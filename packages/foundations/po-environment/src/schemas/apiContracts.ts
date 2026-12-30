import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';

import { routes } from '../types/apiRoutes';
import { ENVIRONMENT_SESSION_CHANNEL } from '../types/environmentSettings';
import { switchMethod, readSwitchMethod, previewSwitchMethod } from './environmentSwitch';

function sessionMethod({
  method,
  ...definition
}: typeof switchMethod | typeof readSwitchMethod | typeof previewSwitchMethod) {
  return { ...definition, kind: 'method' as const, member: method, id: 'environment.' + method };
}

const text = { type: 'string' };
const integer = { type: 'integer' };
const profile = {
  type: 'object',
  properties: { id: text, key: text, label: text },
  required: ['id', 'key', 'label'],
};
const profiles = { type: 'array', items: profile };
const responses = jsonApiResponses({
  type: 'object',
  properties: { revision: integer, defaultId: text, profiles },
  required: ['revision', 'defaultId', 'profiles'],
});
function object(properties: Record<string, object>, required = Object.keys(properties)) {
  return { type: 'object', properties, required };
}
const address = { caller: text, key: text };
const declaration = { ...address, label: text, type: { enum: ['string', 'number', 'boolean'] } };
const value = { anyOf: [text, { type: 'boolean' }, { type: 'number' }] };
const state = { revision: integer, value };
const grant = object({
  requestId: text,
  hostId: text,
  workspaceId: text,
  sessionId: text,
  ...address,
  generation: integer,
  targetId: text,
  sourceId: text,
  holderId: text,
  namespace: text,
  purpose: text,
  destination: text,
  expiresAt: integer,
  revision: integer,
  state: { enum: ['pending', 'active', 'denied', 'revoked'] },
});
const variables = { type: 'array', items: { ...object({ name: text, value: text }), additionalProperties: false } };
const variableState = object({ variables, revision: integer });
const operations = {
  viewVariables: {
    description: 'Read non-secret command variables for one environment.',
    result: variableState,
  },
  writeVariables: {
    description: 'Replace non-secret command variables at the reviewed revision.',
    fields: { variables },
    result: variableState,
  },
  listGrants: {
    description: 'List pending and active grants for this host.',
    result: object({ grants: { type: 'array', items: grant } }),
  },
  revokeGrant: { description: 'Revoke a grant by request ID and revision.', fields: {}, result: grant },
  listDeclarations: {
    description: 'List declared environment settings.',
    result: object({ declarations: { type: 'array', items: object(declaration) } }),
  },
  viewSettings: {
    description: 'Read local settings and per-key revisions by profile ID.',
    result: object({
      settings: {
        type: 'array',
        items: object({ ...declaration, ...state }, [...Object.keys(declaration), 'revision']),
      },
    }),
  },
  writeSetting: {
    description: 'Write one declared setting by profile ID and key revision.',
    fields: { ...address, value },
    result: object(state, ['revision']),
  },
  resetSetting: {
    description: 'Reset one declared setting by profile ID and key revision.',
    fields: address,
    result: object({ revision: integer }),
  },
  settings: { description: 'Read environment profiles and the default.' },
  createProfile: { description: 'Create an environment profile.', fields: { key: text, label: text } },
  updateProfile: { description: 'Rename an environment profile.', fields: { label: text } },
  deleteProfile: { description: 'Delete an environment profile.', fields: {} },
  setDefault: { description: 'Select the default environment.', fields: { profileId: text } },
} satisfies Record<keyof typeof routes, { description: string; fields?: Record<string, object>; result?: object }>;
const channel = { scope: 'host', kind: 'channel', service: 'po.hub', member: ENVIRONMENT_SESSION_CHANNEL } as const;

export const apiContracts = defineApiContract({
  version: 1,
  http: (Object.keys(routes) as Array<keyof typeof routes>).map((id) => {
    const { method, path } = routes[id];
    const operation = operations[id];
    const properties = 'fields' in operation ? { ...operation.fields, expectedRevision: integer } : undefined;
    return {
      id,
      method,
      path: path.replace(':id', '{id}'),
      scope: 'host',
      basePath: 'environment',
      authentication: 'owner',
      description: operation.description,
      ...(path.includes(':id')
        ? { parameters: [{ name: 'id', in: 'path' as const, required: true, schema: text }] }
        : {}),
      ...(properties
        ? {
            body: {
              contentType: 'application/json',
              required: true,
              schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
            },
          }
        : {}),
      responses: 'result' in operation ? jsonApiResponses(operation.result) : responses,
    };
  }),
  sockets: [
    {
      ...sessionMethod(switchMethod),
      description: 'Pin the authorized session or follow the host, checking the expected generation.',
    },
    {
      ...sessionMethod(readSwitchMethod),
      description: 'Reconcile a switch by request ID without repeating the write.',
    },
    {
      ...sessionMethod(previewSwitchMethod),
      description: 'Compare saved session sign-ins for the selected environment.',
    },
    {
      ...channel,
      id: 'environment.view',
      direction: 'server-to-client',
      description: 'Show the effective session environment and available profiles.',
      input: {
        type: 'object',
        properties: {
          active: profile,
          source: { enum: ['default', 'session'] },
          generation: integer,
          default: profile,
          profiles,
          pending: { type: 'boolean' },
          error: text,
        },
        required: ['profiles'],
      },
    },
  ],
  dynamic: [],
});
