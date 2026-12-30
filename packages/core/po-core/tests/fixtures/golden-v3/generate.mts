// Regenerates the golden v3 SQLite fixture with the real pi-durable 1.8.0 stack.
// Run: node packages/core/po-core/tests/fixtures/golden-v3/generate.mts <out-dir>
// ponytail: one-shot generator; it goes away with pi-durable in Phase 6, the fixture stays.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createRegistry, defineExtension, defineTask, Harness } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { openNodeSqliteStorage } from '@agimon-ai/po-host-node';
import { createModels } from '@earendil-works/pi-ai';

const outDir = process.argv[2];
if (!outDir) throw new Error('usage: generate.mts <out-dir>');
mkdirSync(outDir, { recursive: true });
const file = join(outDir, 'session.sqlite');
rmSync(file, { force: true });

const Nap = defineTask<null, { phase: 'start' } | { phase: 'after' }, number>({
  name: 'golden.nap',
  version: 1,
  initial: () => ({ phase: 'start' }),
  phases: {
    start: async (_task, runtime, ctx) => {
      await runtime.sleepUntil(4_102_444_800_000, { phase: 'after' }, ctx);
    },
    after: async () => {
      throw new Error('golden nap never wakes');
    },
  },
  abort: async () => {
    throw new Error('golden nap is never aborted');
  },
});

let clock = 1_700_000_000_000;
const registry = createRegistry();
registry.install(defineExtension({ name: 'golden', tasks: [Nap] }));
const storage = await openNodeSqliteStorage(file);
const harness = await Harness.open(storage, { models: createModels(), registry, now: () => clock++ }, context);
const root = await harness.root(context);
const ids = await root.commit(async (tx) => {
  const user = await tx.appendEntry(root.id, {
    kind: 'message',
    model: [{ role: 'user', content: 'héllo wörld, plain text 你好', timestamp: 1 }],
  });
  const note = await tx.appendEntry(root.id, { kind: 'po.note', data: { secret: 'model-less data', n: 1 } });
  const both = await tx.appendEntry(root.id, {
    kind: 'message',
    model: [{ role: 'user', content: 'with data', timestamp: 2 }],
    data: { kept: true },
  });
  const compaction = await tx.appendEntry(root.id, {
    kind: 'compaction',
    model: [{ role: 'user', content: 'summary of earlier turns', timestamp: 3 }],
    head: 'self',
  });
  return { user: user.id, note: note.id, both: both.id, compaction: compaction.id };
}, context);
// A marker pointing back at a kept earlier entry, as a compaction that keeps a tail does.
await root.commit(
  (tx) => tx.appendEntry(root.id, { kind: 'reset', data: { reason: 'golden' }, head: ids.both }),
  context,
);
const task = await root.commit((tx) => tx.createTask(Nap, null, { ownership: { kind: 'conversation' } }), context);
harness.resume();
for (let i = 0; i < 200; i++) {
  if ((await harness.getTask(task, context))?.state.status === 'sleeping') break;
  await new Promise((resolve) => setTimeout(resolve, 10));
}
const state = (await harness.getTask(task, context))?.state;
if (state?.status !== 'sleeping') throw new Error(`task did not sleep: ${JSON.stringify(state)}`);
await harness.close(context);
// Fold the WAL into the main file so the fixture is one self-contained file.
const writable = new DatabaseSync(file);
writable.exec('PRAGMA journal_mode=DELETE');
writable.close();
rmSync(`${file}-wal`, { force: true });
rmSync(`${file}-shm`, { force: true });

const db = new DatabaseSync(file, { readOnly: true });
const tables = db
  .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((row) => String(row.name));
const dump: Record<string, unknown> = {
  userVersion: db.prepare('PRAGMA user_version').get(),
  ids: { ...ids, task },
  schema: db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),
  rows: Object.fromEntries(
    tables.map((name) => [
      name,
      db
        .prepare(`SELECT * FROM "${name}" ORDER BY rowid`)
        .all()
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v]),
          ),
        ),
    ]),
  ),
};
db.close();
writeFileSync(
  join(outDir, 'dump.json'),
  `${JSON.stringify(dump, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 2)}\n`,
);
console.log('wrote', file);
