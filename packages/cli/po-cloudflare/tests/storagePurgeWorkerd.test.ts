import { expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';

const member = 'v2/orgs/o/members/m/incarnations/1/private';
const workspace = 'v2/orgs/o/workspaces/w';
const session = workspace + '/sessions/s/file';
const otherSession = workspace + '/sessions/ss/file';
const hosted = ['v2/orgs/oo/shelf/file', 'v2/accounts/pp/space/file'];
const registry = ['marketplace/plugin', 'v2/orgs/oo/plugins/file'];
const cases = [
  {
    mode: 'hosted',
    scope: 'org',
    remove: [member, session, 'v2/orgs/o/shelf/file'],
    keep: [...hosted, 'v2/accounts/p/space/file'],
    removeRegistry: [member, 'v2/orgs/o/plugins/file'],
  },
  { mode: 'hosted', scope: 'account', remove: ['v2/accounts/p/space/file'], keep: [...hosted, member, session] },
  {
    mode: 'hosted',
    scope: 'member',
    remove: [member],
    keep: [...hosted, session],
    removeRegistry: [member],
    both: ['v2/orgs/o/members/m/incarnations/2/private', 'v2/orgs/o/members/mm/incarnations/1/private'],
  },
  {
    mode: 'hosted',
    scope: 'workspace',
    remove: [session, otherSession, workspace + '/blobs/file'],
    keep: [...hosted, member, 'v2/orgs/o/workspaces/ww/sessions/s/file'],
  },
  {
    mode: 'hosted',
    scope: 'session',
    remove: [session],
    keep: [...hosted, member, otherSession, workspace + '/blobs/file'],
  },
  {
    mode: 'signed-in',
    scope: 'org',
    remove: ['orgs/o/file', 'runner-logs/orgs/o/file', 'scaffolds/orgs/o/file'],
    keep: ['orgs/oo/file', 'runner-logs/orgs/oo/file', 'scaffolds/orgs/oo/file', 'space/users/p/file'],
  },
  {
    mode: 'signed-in',
    scope: 'account',
    remove: ['space/users/p/file', 'space/users/.meta/p/file', 'scaffolds/people/p/file'],
    keep: ['space/users/pp/file', 'space/users/.meta/pp/file', 'scaffolds/people/pp/file'],
  },
  {
    mode: 'bearer',
    scope: 'org',
    remove: ['d/shelf/file', 'd/sessions/s/file', 'runner-logs/d/file', 'scaffolds/file', 'space/file'],
    keep: ['dd/shelf/file', 'dd/sessions/s/file', 'runner-logs/dd/file'],
  },
  {
    mode: 'signed-in',
    scope: 'session',
    remove: ['orgs/o/sessions/s/file', 'runner-logs/orgs/o/s/file'],
    keep: ['orgs/o/sessions/ss/file', 'runner-logs/orgs/oo/s/file'],
  },
  {
    mode: 'bearer',
    scope: 'session',
    remove: ['d/sessions/s/file', 'runner-logs/d/s/file'],
    keep: ['dd/sessions/s/file', 'runner-logs/d/ss/file'],
  },
];
async function probe(
  { mode, scope, remove, keep, removeRegistry = [], both = [] }: (typeof cases)[number],
  crash?: string,
) {
  const server = createTestHarness({
    root: import.meta.dirname,
    workers: [{ configPath: 'fixtures/storagePurge/wrangler.jsonc' }],
  });
  try {
    await server.listen();
    const artifacts = [...keep, ...both];
    const registries = [...registry, ...both];
    const response = await server.fetch('/', {
      method: 'POST',
      body: JSON.stringify({
        mode,
        scope,
        crash,
        lateKey: remove[0],
        artifacts: [...artifacts, ...remove],
        registries: [...registries, ...removeRegistry],
      }),
    });
    if (!response.ok) throw new Error(await response.text());
    const result = (await response.json()) as { tenant: string; progress: { purge_fence_gen: string } };
    expect(result).toMatchObject({
      artifacts: artifacts.sort(),
      registries: registries.sort(),
      missing: removeRegistry.length ? ['PO_ARTIFACTS', 'PO_REGISTRIES'] : ['PO_ARTIFACTS'],
    });
    return result;
  } finally {
    await server.close();
  }
}
it.each(cases)('drains only $mode $scope objects after missing bindings recover', async (row) => {
  const result = await probe(row);
  const complete = { status: 'complete', receipt: JSON.stringify([result.tenant, result.progress.purge_fence_gen]) };
  expect(result).toMatchObject({
    status: complete,
    replay: complete,
    progress: { state: 'tombstoned-complete' },
    ops: [],
  });
});
it.each(['single_put_inflight', 'multipart_completing', 'delete_inflight'])(
  're-sweeps without releasing crashed %s',
  async (kind) => {
    const result = await probe(
      cases.find((row) => row.mode === 'hosted' && row.scope === 'session')!,
      kind,
    );
    const pending = { status: 'pending' };
    expect(result).toMatchObject({
      status: pending,
      replay: pending,
      progress: { state: 'tombstoned-purging', receipt: null, escalated: 1 },
      ops: [{ kind }],
    });
  },
);
