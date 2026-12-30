/// <reference types="@cloudflare/workers-types" />

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import {
  sanitizePluginDbPrefix,
  fromSqliteDatabase,
  DURABLE_OBJECT_SQLITE_DB_CAPABILITIES,
} from '@agimon-ai/po-contract/db';
import { createPoDb, scopedNamespace } from '@agimon-ai/po-db';
import { createPeerReplayGuardAsync } from '@agimon-ai/po-network';
import networkMigrations from '@agimon-ai/po-network/extensions/migrations.sqlite';
import models from '@agimon-ai/po-network/extensions/models.sqlite';
import { spaceUsersRoot } from '@agimon-ai/po-space';

import { CALENDAR_HOST_SQL } from '../../../../../../layers/automation/po-calendar/src/constants/calendar';
import { CALENDAR_HOST_INDEX_SQL } from '../../../../../../layers/automation/po-calendar/src/services/calendarSql';
import { createCalendarStore } from '../../../../../../layers/automation/po-calendar/src/services/calendarStore';
import { SIGNATURE_HEADER } from '../../../../../foundations/po-network/src/services/peerTransport/config';
import { artifactPath } from '../../../src/composition/artifactPath';
import { DO_HOME } from '../../../src/composition/doFileSystem';
import { DoFileStore } from '../../../src/composition/doFileSystem';
import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';
import { PoIdentityObject } from '../../../src/composition/poIdentityObject';
import { PoOwnerObject } from '../../../src/composition/poOwnerObject';
import { SessionBlobs } from '../../../src/composition/sessionBlobs';
import { sqlCost } from '../../support/sqlCost';
import { openWorkflowStore } from '../workflowDatabase';

function seed(db: SqlStorage, count: number, insert: string, ...bindings: number[]) {
  db.exec(
    'WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n < ?) ' + insert + ' FROM series',
    count,
    ...bindings,
  );
}

// Scope instrumentation to one completed operation, never schema setup or fixture writes.
async function measure(db: SqlStorage, run: () => Promise<boolean> | boolean) {
  const exec = db.exec.bind(db);
  const sample = sqlCost({ exec });
  db.exec = sample.sql.exec;
  try {
    if (!(await run())) throw new Error('Unexpected scale fixture result: ' + run);
    return sample.finish();
  } finally {
    db.exec = exec;
  }
}

export class RosterProbe extends PoIdentityObject {
  async sampleRoster() {
    await this.overduePurges(Date.now());
    const db = this.ctx.storage.sql;
    db.exec(
      "INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('person','Person','person@example.test',1,1,1)",
    );
    db.exec("INSERT INTO organization (id,name,slug,createdAt) VALUES ('org','Org','org',1)");
    db.exec("INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES ('member','org','person','member',1)");
    db.exec("UPDATE identity_roster_epoch SET epoch=5000 WHERE networkId='org'");
    seed(
      db,
      40,
      `INSERT INTO identity_roster_host(networkId,hostId,subject,entry,enrollmentGeneration)
      SELECT 'org','host-'||n,'person',json_object('payload',json_object('networkId','org','hostId','host-'||n)),1`,
    );
    // Two voter changes per host after the term history. Only the latest per host survives.
    seed(
      db,
      5000,
      `INSERT INTO identity_roster_change(networkId,epoch,entry)
      SELECT 'org',n,json_object('payload',json_object('networkId','org','epoch',n,'hostId','host-'||((n-1)%40+1),'change',json_object('kind',CASE WHEN n>4920 THEN 'voter' ELSE 'term' END)))`,
    );
    await this.rosterIssuerPublicKey();
    return measure(db, async () => {
      const { payload } = await this.networkRoster('person', 'org');
      return payload.hosts.length === 40 && payload.changes.length === 40;
    });
  }
}

export class SqlCostProbe extends PoOwnerObject {
  protected override storageLayout() {
    return this.ctx.id.equals(this.env.PO_OWNER.idFromName('owner')) ? ('v1' as const) : ('v2' as const);
  }

  async sample() {
    const storage = this.ctx.storage;
    const db = storage.sql;
    const database = new DurableObjectDatabase(storage);
    await database.exec([...CALENDAR_HOST_SQL, ...CALENDAR_HOST_INDEX_SQL].join(';'));
    const store = await createCalendarStore({ database });
    const future = Date.now() + 3600000;
    seed(
      db,
      50,
      `INSERT INTO calendar_events(id,data) SELECT n,json_object('status','active','nextDueAt',?+n)`,
      future,
    );
    seed(
      db,
      10000,
      `INSERT INTO calendar_occurrences(id,event_id,revision,due_at,data)
      SELECT n,(n-1)%50+1,1,?+n,json_object('centralJob',json_object('phase','pending','expiresAt',?+n+100))`,
      future,
      future,
    );
    db.exec(`INSERT INTO calendar_actionable_deadlines(occurrence_id,phase,deadline_ms)
      SELECT id,'pending',due_at+100 FROM calendar_occurrences`);
    const calendar = await measure(
      db,
      async () => (await store.nextDeadline()) === future + 1 && (await store.nextQueueDeadline?.()) === future + 101,
    );

    seed(db, 500, "INSERT INTO owner_sessions_list(id,workspace,name,created) SELECT n,'ws','Session '||n,n");
    const sessions = await measure(db, () => this.listSessions('ws').length === 500);

    const files = new DoFileStore(storage, 'fixture');
    await files.put('/workspace/nested', 'directory', null);
    storage.transactionSync(() => {
      const count = 4999;
      seed(
        db,
        count,
        `INSERT INTO po_fs_entries(path,kind,content,size,mtime_ms,parent,file_rev)
         SELECT '/workspace/' || CASE WHEN n<=50 THEN n ELSE 'nested/' || n END,'file',X'00',1,0,
           CASE WHEN n<=50 THEN '/workspace' ELSE '/workspace/nested' END,
           (SELECT next_file_rev FROM po_fs_meta) + n - 1`,
      );
      db.exec(
        'UPDATE po_fs_meta SET next_file_rev=next_file_rev+?, inline_bytes_total=inline_bytes_total+?',
        count,
        count,
      );
    });
    const directory = await measure(db, () => files.children('/workspace').length === 51);
    const turn = (fs: ReturnType<DoFileStore['view']>, text: string) =>
      measure(db, async () => {
        for (let n = 1; n <= 50; n++) {
          const result = await fs.writeFile(String(n), text, BACKGROUND_CONTEXT);
          if (!result.ok) throw result.error;
        }
        return true;
      });

    const smallFileTurn = await turn(files.view(), 'text');
    const unexpected = async (): Promise<never> => {
      throw new Error('Unexpected blob access');
    };
    const blobs = new SessionBlobs(storage, {
      org: 'org',
      workspace: 'ws',
      bucket: {} as R2Bucket,
      acquire: unexpected,
      cancel: unexpected,
      release: unexpected,
      schedule: unexpected,
    });
    const hybrid = new DoFileStore(storage, 'fixture', {}, blobs).view();
    const hybridTurn = await turn(hybrid, 'edited');
    if (JSON.stringify(hybridTurn) !== JSON.stringify(smallFileTurn))
      throw new Error('Hybrid SQL costs differ: ' + JSON.stringify({ smallFileTurn, hybridTurn }));

    const handle = createPoDb({ connection: fromSqliteDatabase(database, DURABLE_OBJECT_SQLITE_DB_CAPABILITIES) });
    const workflowPrefix = sanitizePluginDbPrefix('@agimon-ai/po-workflow');
    const workflows = await openWorkflowStore({ db: handle });
    db.exec(`INSERT INTO ${workflowPrefix}_runs(run_id,authority_id,workspace_id,run_key,lineage_id,generation,owner_session_id,lifecycle,active,revision,configuration,context,state,created_at,updated_at)
      VALUES ('run','authority','ws','key','lineage',1,'owner','running',1,1,'{}','{}','{}',1,1)`);
    seed(
      db,
      2000,
      `INSERT INTO ${workflowPrefix}_artifact_versions(version_id,lineage_id,run_id,path,seq,sha,size,writer,created_at)
      SELECT n,'lineage','run','file-'||(n%40),n,'sha',1,'{}',n`,
    );
    const workflow = await measure(
      db,
      async () => (await workflows.listArtifactVersions('run', 'file-1')).length === 50,
    );
    const [network] = networkMigrations;
    const namespace = handle.namespace(network.prefix, { ownerPackage: network.ownerPackage });
    await namespace.migrate(network.migrations, { sqlite: models });
    const guard = await createPeerReplayGuardAsync(scopedNamespace(namespace));
    seed(
      db,
      5000,
      `INSERT INTO ${network.prefix}_replays(signature,expires_at,host_id) SELECT n,n+100,'peer-'||(n%10)`,
    );
    // Model a migrated guard after the one-time legacy count bootstrap.
    db.exec('UPDATE ' + network.prefix + '_replay_meta SET total=5000 WHERE id=1');
    const request = new Request('https://peer.invalid', { headers: { [SIGNATURE_HEADER]: 'new' } });
    const replayAdmission = await measure(db, () => guard.admit(request, 100));
    const replay = await measure(db, async () => (await guard.admitResult(request, 100)) === 'replayed');
    return { calendar, sessions, directory, smallFileTurn, workflow, replayAdmission, replay };
  }
}
export const sqlCostWorker = {
  async fetch(
    _request: Request,
    env: { PO_OWNER: DurableObjectNamespace<SqlCostProbe>; PO_IDENTITY: DurableObjectNamespace<RosterProbe> },
  ) {
    if (new URL(_request.url).pathname === '/roles') {
      const account = () => env.PO_OWNER.getByName('account:alice');
      const org = () => env.PO_OWNER.getByName('org:acme');
      const mount = { personKey: 'alice', area: 'personal' as const, root: '/personal' };
      await org().bindOwnerOrg('acme');
      const key = spaceUsersRoot(artifactPath, {}, DO_HOME) + '/' + 'a'.repeat(64);
      const second = env.PO_OWNER.getByName('org:second');
      await second.bindOwnerOrg('second');
      const first = await org().acquireSpaceLock(key);
      const waiting = second.acquireSpaceLock(key);
      const blocked = await Promise.race([waiting.then(() => false), scheduler.wait(50).then(() => true)]);
      await org().releaseSpaceLock(key, first);
      const next = await waiting;
      await second.releaseSpaceLock(key, next);
      const refused = await Promise.all(
        [
          account().accountAcquireSpaceLock(key),
          org().accountAcquireSpaceLock(key),
          account().listClientDevices(),
          account().listWorkspaces(),
          account().bindOwnerOrg('acme'),
          org().accountGet(mount, mount.root),
          account().accountGet({ ...mount, personKey: 'bob' }, mount.root),
          account().accountScaffoldReadSettings('alice', { scope: 'host', tenantKey: 'org:acme' }),
        ].map(async (operation) => {
          try {
            await operation;
            return 'allowed';
          } catch (error) {
            return String(error);
          }
        }),
      );
      return Response.json({
        blocked,
        refused,
        workspaces: (await org().listWorkspaces()).length,
        row: await account().accountGet(mount, mount.root),
      });
    }
    const costs = await env.PO_OWNER.getByName('owner').sample();
    const roster = await env.PO_IDENTITY.get(env.PO_IDENTITY.newUniqueId()).sampleRoster();
    return Response.json({ ...costs, roster });
  },
};

// workerd requires the default Worker entrypoint to dispatch fetch requests.
export default sqlCostWorker;
