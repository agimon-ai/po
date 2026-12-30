/// <reference types="@cloudflare/workers-types" />
import { Workspace } from '@cloudflare/computer';
import { DurableObject } from 'cloudflare:workers';

import { ComputerFileStore, RoutedFileStore } from '../../src/composition/computerFileStore';
import { DoFileStore } from '../../src/composition/doFileSystem';
import { artifactRoutes } from '../../src/composition/r2FileStore';
import { SessionObjectMutations } from '../../src/composition/sessionObjectMutations';
import { storageAuthority } from '../../src/composition/storageAuthority';
import { VfsSync } from '../../src/composition/vfsSync';
import { DestinationTaken } from '../../src/dataTypes/doFileSystemErrors';

export class TransferTest extends DurableObject<{ BACKUP: R2Bucket }> {
  async alarm() {
    await storageAuthority(this.ctx.storage, this.env.BACKUP, 'org:one').recover();
  }

  async fetch() {
    const { storage } = this.ctx;
    const { fs } = new Workspace({ storage });
    const sync = new VfsSync(storage, this.env.BACKUP, { org: 'one', workspace: 'ws', session: 's' });
    const rows = new ComputerFileStore(fs, sync);
    const po = new DoFileStore(storage, 'test');
    const routes = [{ root: '/workspace', rows }];
    const routed = new RoutedFileStore(po, routes);
    const key = '/workspace/file';
    await po.put('/local', 'directory', null);
    await po.put('/local/a', 'file', new TextEncoder().encode('hello'));
    await routed.move('/local/a', key);
    if (po.get('/local/a') || (await fs.readFile(key, 'utf8')) !== 'hello') throw new Error('failed to publish');
    await po.put('/local/b', 'file', new TextEncoder().encode('other'));
    try {
      await routed.move('/local/b', key);
      throw new Error('replaced destination');
    } catch (error) {
      if (!(error instanceof DestinationTaken) || !po.get('/local/b')) throw error;
    }
    await routed.move(key, '/local/c');
    if (sync.journal.get(key)?.kind !== 'deleted' || !po.get('/local/c')) throw new Error('failed reverse transfer');
    const endpoint = rows.transfer!;
    const publish = endpoint.publishExclusive.bind(endpoint);
    endpoint.publishExclusive = async (op, stream) => {
      await publish(op, stream);
      throw new Error('lost acknowledgement');
    };
    try {
      await routed.move('/local/c', key);
      throw new Error('expected crash');
    } catch (error) {
      if (!(error instanceof Error && error.message === 'lost acknowledgement')) throw error;
    }
    if ((await new RoutedFileStore(po, routes).recoverTransfers()) || po.get('/local/c'))
      throw new Error('recovery failed');
    await fs.writeFile(key, new Uint8Array(1100000));
    const src = await endpoint.pin(key);
    if (!src) throw new Error('missing pin');
    const op = {
      ...src,
      srcKey: key,
      srcAuthority: endpoint.authority,
      dstKey: '/local/c',
      dstAuthority: po.transfer.authority,
      opId: 'op',
      createdMs: 1,
      expiresMs: 2,
    };
    const reader = (await endpoint.openPinned(op)).getReader();
    if ((await reader.read()).value?.length !== 524288) throw new Error('unexpected chunk size');
    await fs.writeFile(key, new Uint8Array(1100000));
    await endpoint.deletePinned(op);
    if (sync.journal.get(key)?.kind !== 'file') throw new Error('deleted replacement');
    try {
      await reader.read();
      throw new Error('read replacement');
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('stale VFS'))) throw error;
    }
    const prefix = 'v2/orgs/one/sessions/s/artifacts/';
    const mutations = new SessionObjectMutations(storage, this.env.BACKUP, prefix, async () => {});
    const mounts = artifactRoutes(
      this.env.BACKUP,
      'one',
      's',
      's',
      { artifacts: prefix, shelf: 'v2/orgs/one/shared/shelf/' },
      storage,
      mutations,
      storageAuthority(storage, this.env.BACKUP, 'org:one'),
    );
    const [shelf, artifacts] = mounts;
    const session = new RoutedFileStore(po, mounts);
    const source = artifacts!.root + '/file';
    const target = shelf!.root + '/file';
    await artifacts!.rows.put(source, 'file', new TextEncoder().encode('hello'));
    await session.move(source, target);
    if (mutations.artifactBytes() !== 0 || !(await shelf!.rows.get(target)) || (await artifacts!.rows.get(source)))
      throw new Error('fenced session move failed');
    try {
      await shelf!.rows.transfer!.pin(target);
      throw new Error('unfenced shelf accepted');
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('exclusive writer'))) throw error;
    }
    return new Response('ok');
  }
}

export default {
  fetch(request: Request, env: { TEST: DurableObjectNamespace<TransferTest> }) {
    return env.TEST.getByName('test').fetch(request);
  },
};
