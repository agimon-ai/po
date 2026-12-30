import { resolve } from 'node:path';

import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';

import { roundTrip } from './g1/roundTrip';

const expected = {
  signup: true,
  signin: true,
  org: 'G1 org',
  member: 'owner',
  rollback: 'forced rollback',
  rollbackRows: 0,
  rollbackMembers: 0,
  firstWorkspaceOrgs: 1,
  firstWorkspaceMembers: 1,
  markers: 1,
  sameOrg: true,
  updated: 1,
};

it('G1: Better Auth over po/sqlite on Node', async () => {
  const result = await roundTrip({ abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) });
  console.log('G1 Node', result);
  expect(result).toMatchObject(expected);
  expect(result.deleted).toBeGreaterThan(0);
});

it('G1: the same adapter on Miniflare/workerd DO SQLite', async () => {
  const server = createTestHarness({
    root: resolve(import.meta.dirname, '..'),
    workers: [{ configPath: 'wrangler.g1.jsonc' }],
  });
  try {
    await server.listen();
    const response = await server.fetch('/');
    const result = await response.json();
    console.log('G1 workerd', result);
    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result).toMatchObject(expected);
  } finally {
    await server.close();
  }
});
