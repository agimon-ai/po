import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins';

import { openIdentity, poAdapter } from './adapter';

export async function roundTrip(service: PoSqliteService) {
  const options = {
    baseURL: 'http://localhost:3000',
    secret: 'g1-only-not-a-production-secret-0123456789',
    emailAndPassword: { enabled: true },
    plugins: [organization()],
  };
  const database = await openIdentity(service, options, ':memory:');
  // Reopening migrations must be a no-op.
  const reopened = await openIdentity({ abiVersion: 1, open: async () => database }, options);
  if (reopened !== database) throw new Error('Unexpected database');
  const auth = betterAuth({ ...options, database: poAdapter(database) });
  const signup = await auth.api.signUpEmail({
    body: { name: 'G1', email: 'g1@example.com', password: 'g1-password-12345' },
  });
  const signin = await auth.api.signInEmail({ body: { email: 'g1@example.com', password: 'g1-password-12345' } });
  if (signup.user.id !== signin.user.id || !signin.token) throw new Error('Sign-in did not round trip');
  const headers = new Headers();
  // Use the signed session cookie produced by the HTTP API, not an unsigned token.
  const loginResponse = await auth.api.signInEmail({
    body: { email: 'g1@example.com', password: 'g1-password-12345' },
    asResponse: true,
  });
  headers.set('cookie', loginResponse.headers.get('set-cookie')!.split(';')[0]!);
  const org = await auth.api.createOrganization({ headers, body: { name: 'G1 org', slug: 'g1-org' } });
  if (!org) throw new Error('No organization');
  const full = await auth.api.getFullOrganization({ headers, query: { organizationId: org.id } });
  if (!full || full.members.length !== 1 || full.members[0]!.userId !== signup.user.id)
    throw new Error('Member did not round trip');
  const context = await auth.$context;
  const adapter = context.adapter;
  let rollback = '';
  try {
    await adapter.transaction(async (tx) => {
      await tx.create({
        model: 'organization',
        data: { id: 'rolled-back', name: 'rollback', slug: 'rollback', createdAt: new Date() },
        forceAllowId: true,
      });
      await tx.create({
        model: 'member',
        data: { organizationId: 'rolled-back', userId: signup.user.id, role: 'owner', createdAt: new Date() },
      });
      throw new Error('forced rollback');
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'forced rollback') throw error;
    rollback = error.message;
  }
  const rollbackRows = await adapter.count({ model: 'organization', where: [{ field: 'slug', value: 'rollback' }] });
  const rollbackMembers = await adapter.count({
    model: 'member',
    where: [{ field: 'organizationId', value: 'rolled-back' }],
  });
  if (rollbackRows || rollbackMembers || !rollback) throw new Error('Rollback leaked rows');

  const firstWorkspace = () =>
    database.transaction(async (executor) => {
      const existing = await executor.get<{ organizationId: string }>(
        'SELECT organizationId FROM first_workspace WHERE marker = ?',
        'first-workspace',
      );
      if (existing) return existing.organizationId;
      const tx = poAdapter(database, executor)(options);
      const created = await tx.create<{ id: string }>({
        model: 'organization',
        data: { name: 'First workspace', slug: 'first-workspace', createdAt: new Date() },
      });
      await tx.create({
        model: 'member',
        data: { organizationId: created.id, userId: signup.user.id, role: 'owner', createdAt: new Date() },
      });
      await executor.run(
        'INSERT INTO first_workspace (marker, organizationId) VALUES (?, ?)',
        'first-workspace',
        created.id,
      );
      return created.id;
    });
  const concurrent = await Promise.all([firstWorkspace(), firstWorkspace()]);
  const firstWorkspaceOrgs = await adapter.count({
    model: 'organization',
    where: [{ field: 'slug', value: 'first-workspace' }],
  });
  const markers = await database.get<{ n: number }>('SELECT COUNT(*) AS n FROM first_workspace');
  const firstWorkspaceMembers = await adapter.count({
    model: 'member',
    where: [{ field: 'organizationId', value: concurrent[0] }],
  });
  if (concurrent[0] !== concurrent[1] || firstWorkspaceOrgs !== 1 || markers?.n !== 1 || firstWorkspaceMembers !== 1)
    throw new Error('Duplicate first workspace');
  const updated = await adapter.updateMany({
    model: 'organization',
    where: [{ field: 'slug', value: 'first-workspace' }],
    update: { name: 'Renamed workspace' },
  });
  const deleted = await adapter.deleteMany({ model: 'session', where: [{ field: 'userId', value: signup.user.id }] });
  if (updated !== 1 || deleted < 1) throw new Error('Incorrect mutation counts');
  const result = {
    signup: true,
    signin: true,
    org: full.name,
    member: full.members[0]!.role,
    rollback,
    rollbackRows,
    rollbackMembers,
    firstWorkspaceOrgs,
    firstWorkspaceMembers,
    markers: markers.n,
    sameOrg: concurrent[0] === concurrent[1],
    updated,
    deleted,
  };
  await database.close();
  return result;
}
