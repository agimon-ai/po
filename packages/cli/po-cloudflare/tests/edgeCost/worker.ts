/// <reference types="@cloudflare/workers-types" />
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { DurableObject } from 'cloudflare:workers';

import { RoutedFileStore } from '../../src/composition/computerFileStore';
import { DoFileStore, DoFileSystem, DO_WORKSPACE } from '../../src/composition/doFileSystem';
import { PoIdentityObject } from '../../src/composition/poIdentityObject';
import { PoNetworkObject } from '../../src/composition/poNetworkObject';
import { PoOwnerObject } from '../../src/composition/poOwnerObject';
import { PoWorkspaceObject } from '../../src/composition/poWorkspaceObject';
import { artifactRoutes } from '../../src/composition/r2FileStore';
import { EdgeCost, type Target } from '../support/edgeCost';
import { sqlCost } from '../support/sqlCost';

export { PoNetworkObject, PoOwnerObject, PoWorkspaceObject };
interface Env {
  PO_IDENTITY: DurableObjectNamespace<IdentityProbe>;
  PO_NETWORKS: DurableObjectNamespace<PoNetworkObject>;
  PO_OWNER: DurableObjectNamespace<PoOwnerObject>;
  PO_WORKSPACES: DurableObjectNamespace<PoWorkspaceObject>;
  DRIVER: DurableObjectNamespace<Driver>;
  BUCKET: R2Bucket;
}

export class IdentityProbe extends PoIdentityObject {
  #seeded = false;
  async readCost() {
    const sql = this.ctx.storage.sql;
    if (!this.#seeded) {
      await this.overduePurges(Date.now()); // Boot the real identity schema before measuring membership.
      sql.exec(
        "INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('person','Person','person@example.test',1,1,1)",
      );
      sql.exec("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('org','Org','org',1)");
      sql.exec(
        "INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('member','org','person','member',1)",
      );
      this.#seeded = true;
    }
    const exec = sql.exec.bind(sql);
    const cost = sqlCost({ exec });
    sql.exec = cost.sql.exec;
    try {
      if (!(await this.orgRole('person', 'org'))) throw new Error('Missing membership');
      return cost.finish().rowsRead;
    } finally {
      sql.exec = exec;
    }
  }
}

export class Driver extends DurableObject<Env> {
  async run(target: Target, n: number) {
    const cost = new EdgeCost();
    const identity = cost.stub('identity-1', this.env.PO_IDENTITY.getByName('identity-1'));
    const owner = cost.stub('account:<personKey>', this.env.PO_OWNER.getByName('account:person'));
    const workspace = cost.stub('PoWorkspaceObject', this.env.PO_WORKSPACES.getByName('org/ws'));
    const network = cost.stub('org-colocated', this.env.PO_NETWORKS.getByName('org'));
    const rows: number[] = [];
    for (let i = 0; i < n; i++) {
      switch (target) {
        case 'identity-1':
          rows.push(await identity.readCost());
          break;
        case 'account:<personKey>':
          await owner.accountScaffoldReadSettings('person', { scope: 'personal', tenantKey: 'personal:person' });
          break;
        case 'PoWorkspaceObject':
          await workspace.read('org', 'ws');
          break;
        case 'org-colocated':
          await network.listClientDevices('org');
          break;
      }
    }
    return { rows, counts: cost.counts, ms: cost.samples.map((s) => s.ms) };
  }
  async files(n: number) {
    const table = new DoFileStore(this.ctx.storage, this.ctx.id.toString());
    const writes = [];
    const seed = new DoFileSystem(table, DO_WORKSPACE);
    for (let i = 0; i < n; i++) {
      const result = await seed.writeFile('small-' + i, 'original', BACKGROUND_CONTEXT);
      if (!result.ok) throw result.error;
    }
    for (let i = 0; i < n; i++) {
      const cost = new EdgeCost();
      const routes = artifactRoutes(cost.bucket(this.env.BUCKET), 'org', 'session');
      const fs = new DoFileSystem(new RoutedFileStore(table, routes), DO_WORKSPACE);
      const result = await fs.writeFile('small-' + i, 'text', BACKGROUND_CONTEXT);
      if (!result.ok) throw result.error;
      writes.push(cost.counts);
    }
    const control = new EdgeCost();
    const bucket = control.bucket(this.env.BUCKET);
    await bucket.put('control', 'text');
    await bucket.list();
    await bucket.head('control');
    await (await bucket.get('control'))?.text();
    await bucket.delete('control');
    const workspace = this.env.PO_WORKSPACES.getByName('org/ws');
    await control.stub('PoWorkspaceObject', workspace).configure('org', 'ws', {});
    return { writes, control: control.counts };
  }
}
export default {
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    const driver = env.DRIVER.getByName('org/driver');
    const n = Number(url.searchParams.get('n'));
    return Response.json(
      url.pathname === '/files'
        ? await driver.files(n)
        : await driver.run(decodeURIComponent(url.pathname.slice(1)) as Target, n),
    );
  },
};
