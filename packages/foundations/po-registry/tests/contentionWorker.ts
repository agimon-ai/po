import { once } from 'node:events';

import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createRegistryStore } from '@agimon-ai/po-registry';
import models from '@agimon-ai/po-registry/extensions/models.sqlite';

import { host, request } from './contentionHost.ts';

const db = await createTestPoDb(process.argv[2]);
db.admitModels('@agimon-ai/po-registry', models);
const store = createRegistryStore(db, 'scope').leases;
const dispatch = host(store, () => 100);
const token = crypto.randomUUID();
async function race(operation: Promise<unknown>) {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && error.message === 'PO_REGISTRY_CONFLICT') return null;
    throw error;
  }
}
process.send?.('ready');
await once(process, 'message');
process.send?.('writing');
const port = await race(dispatch('port/claim', { ...request, port: 43210, claimToken: token }));
const proc = await race(dispatch('process/register', { ...request, pid: process.pid, leaseToken: token }));
const lock = await race(dispatch('lock/acquire', { ...request, lockToken: token }));
await db.close();
process.send?.({ port, proc, lock, token });
