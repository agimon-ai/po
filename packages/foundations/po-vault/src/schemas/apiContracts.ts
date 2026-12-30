import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';

import { VAULT_SETTINGS_PATH } from '../constants/vault';

const text = { type: 'string' };
const revision = { type: 'integer', minimum: 1 };
const shared = { type: 'boolean' };
const address = { namespace: text, key: text };
const saved = { revision, updatedAt: { type: 'integer' } };
const host = { scope: 'host', basePath: 'vault', authentication: 'owner' } as const;
const target = { name: 'environmentId', in: 'query', required: false, schema: text } as const;
function object(properties: Record<string, object>, required = Object.keys(properties)) {
  return { type: 'object', properties, required };
}
function body(fields: Record<string, object>, explicit = false) {
  const properties = { ...fields, environmentId: text };
  return {
    contentType: 'application/json',
    required: true,
    schema: object(properties, Object.keys(explicit ? properties : fields)),
  };
}
const ok = object({ ok: { const: true } });
const pendingRemoval = object({ id: text, undoUntil: { type: 'integer' } });
const entry = {
  ...address,
  ...saved,
  shared,
  sourceId: text,
  holder: text,
  holderId: text,
  inherited: { type: 'boolean' },
};
const afterReset = object({ sourceId: text, holder: text, holderId: text, revision });
const path = VAULT_SETTINGS_PATH;
export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      ...host,
      id: 'listComposerSecrets',
      method: 'GET',
      path: path + '/secret',
      parameters: [target],
      description: 'List reserved secret metadata for the owner composer.',
      responses: jsonApiResponses(
        object({ entries: { type: 'array', items: object(entry) }, account: { type: 'boolean' } }),
      ),
    },
    {
      ...host,
      id: 'createComposerSecret',
      method: 'POST',
      path: path + '/secret',
      description: 'Create an owner-authorized secret with explicit destinations.',
      body: body(
        {
          shared,
          expectRevision: { type: 'null' },
          draft: object(
            {
              name: text,
              value: { ...text, writeOnly: true },
              sites: text,
              iosApps: text,
              macApps: text,
              plugin: text,
            },
            ['name', 'value', 'sites', 'iosApps', 'macApps'],
          ),
        },
        true,
      ),
      responses: jsonApiResponses(object(saved)),
    },
    {
      ...host,
      id: 'listEntries',
      method: 'GET',
      path,
      parameters: [target],
      description: 'List Vault metadata for the selected environment and inherited defaults.',
      responses: jsonApiResponses(
        object({
          environmentId: text,
          canManageVault: { type: 'boolean' },
          account: { type: 'boolean' },
          protection: text,
          entries: { type: 'array', items: object({ ...entry, pendingRemoval, afterReset }, Object.keys(entry)) },
        }),
      ),
    },
    {
      ...host,
      id: 'putEntry',
      method: 'PUT',
      path,
      description: 'Create or replace a secret at the selected destination.',
      body: body({
        ...address,
        shared,
        text: { ...text, writeOnly: true },
        expectRevision: { anyOf: [revision, { type: 'null' }] },
      }),
      responses: jsonApiResponses(object(saved)),
    },
    {
      ...host,
      id: 'moveEntry',
      method: 'POST',
      path: path + '/move',
      description: 'Move a selected entry between device and account.',
      body: body({ ...address, shared, revision }),
      responses: jsonApiResponses(object(saved)),
    },
    {
      ...host,
      id: 'removeEntry',
      method: 'DELETE',
      path,
      description: 'Schedule device removal or immediately remove a shared entry.',
      parameters: [
        target,
        ...Object.entries({ ...address, shared, revision }).map(([name, schema]) => ({
          name,
          schema,
          in: 'query' as const,
          required: true,
        })),
      ],
      responses: { ...jsonApiResponses(ok), ...jsonApiResponses(object({ pendingRemoval }), 202) },
    },
    ...(['undo', 'commit'] as const).map((id) => ({
      ...host,
      id,
      method: 'POST' as const,
      path: path + '/' + id,
      description:
        id === 'undo'
          ? 'Cancel a pending device removal before expiry.'
          : 'Reauthorize and commit a device removal after expiry.',
      body: body({ ...address, id: text, revision }, true),
      responses: jsonApiResponses(ok),
    })),
  ],
  sockets: [],
  dynamic: [],
});
