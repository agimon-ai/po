import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { rolldown } from 'rolldown';
import { afterEach, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));
const CHILD_SCRIPT = resolve(REPO_ROOT, 'packages/cli/po-cli/tests/system/support/objectiveCrashChild.mjs');
const FEEDBACK = 'layers/agent/po-user-feedback/';
const NETWORK = 'packages/foundations/po-network/';
const INTELLIGENCE = 'packages/foundations/po-intelligence/';

/** Packages may not import each other's sources, so the test loads the real ones by path. */
async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

interface Actor {
  readonly sessionId: string;
  readonly main: boolean;
}
interface ObjectiveKey {
  readonly ownerType: 'organization' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}
interface Decision {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly digest: string;
  readonly asked?: { readonly positionId: string };
}
interface Book {
  status(key: ObjectiveKey): Promise<{ readonly value?: number }>;
  read(key: ObjectiveKey): Promise<{ readonly target?: number } | undefined>;
  readonly decisions: {
    decide(by: Actor | 'owner', answer: unknown): Promise<unknown>;
    waitingFor(positionId?: string): Promise<readonly Decision[]>;
    refresh(): Promise<unknown>;
  };
  readonly reviews: {
    days(positionId: string): Promise<readonly { readonly day: string; readonly outcome: string }[]>;
    closeDays(): Promise<unknown>;
  };
}
interface Chart {
  close(): unknown;
}
interface Blocker {
  readonly id: string;
  readonly revision: number;
  readonly lastSend?: { readonly asked?: { readonly positionId: string } };
}
interface Desk {
  open(): Promise<readonly Blocker[]>;
  forOwner(): Promise<readonly unknown[]>;
  decide(by: Actor | 'owner', id: string, revision: number, decision: unknown): Promise<unknown>;
  follow(chart: Chart): () => void;
  dispose(): unknown;
}
type Factory<T> = (options: Record<string, unknown>) => T;
interface ReadySignal {
  readonly event: 'DURABLE_READY';
  readonly pid: number;
  readonly totalValue: number;
  readonly smallDecisionId: string;
  readonly largeDecisionId: string;
  readonly blockerIds: readonly string[];
  readonly clockNow: number;
}

const [
  { createBlockerDesk },
  { createBlockerStore },
  { createPositionService },
  { createObjectiveBook },
  { createDecisionDuty },
] = await Promise.all([
  loadModule<{ createBlockerDesk: Factory<Promise<Desk>> }>(`${FEEDBACK}src/services/blockerDesk/index.ts`),
  loadModule<{ createBlockerStore: Factory<unknown> }>(`${FEEDBACK}src/services/blockerStore/index.ts`),
  loadModule<{ createPositionService: Factory<Promise<Chart>> }>(`${NETWORK}src/services/positionService/index.ts`),
  loadModule<{ createObjectiveBook: Factory<Book> }>(`${INTELLIGENCE}src/services/objectiveBook/index.ts`),
  loadModule<{ createDecisionDuty: Factory<{ dispose(): unknown; follow(chart: Chart): () => void }> }>(
    `${INTELLIGENCE}src/services/objectiveBook/decisionDuty.ts`,
  ),
]);

const VIRTUAL_ENTRY = '\0objective-crash-runtime';

async function bundleChildRuntime(outFile: string): Promise<void> {
  const runtimeSource = [
    `export { createBlockerDesk } from ${JSON.stringify(resolve(REPO_ROOT, `${FEEDBACK}src/services/blockerDesk/index.ts`))};`,
    `export { createBlockerStore } from ${JSON.stringify(resolve(REPO_ROOT, `${FEEDBACK}src/services/blockerStore/index.ts`))};`,
    `export { createPositionService } from ${JSON.stringify(resolve(REPO_ROOT, `${NETWORK}src/services/positionService/index.ts`))};`,
    `export { createObjectiveBook } from ${JSON.stringify(resolve(REPO_ROOT, `${INTELLIGENCE}src/services/objectiveBook/index.ts`))};`,
    `export { createDecisionDuty } from ${JSON.stringify(resolve(REPO_ROOT, `${INTELLIGENCE}src/services/objectiveBook/decisionDuty.ts`))};`,
    `export { default as networkMigrations, models as networkModels } from ${JSON.stringify(resolve(REPO_ROOT, NETWORK + 'generated/migrations.ts'))};`,
    `export { default as intelligenceMigrations, models as intelligenceModels } from ${JSON.stringify(resolve(REPO_ROOT, INTELLIGENCE + 'generated/migrations.ts'))};`,
    `export { default as feedbackMigrations, models as feedbackModels } from ${JSON.stringify(resolve(REPO_ROOT, FEEDBACK + 'generated/migrations.ts'))};`,
  ].join('\n');

  const bundle = await rolldown({
    input: VIRTUAL_ENTRY,
    platform: 'node',
    external: [/^node:/u],
    plugins: [
      {
        name: 'objective-crash-runtime-entry',
        resolveId(id) {
          if (id === VIRTUAL_ENTRY) return id;
          return undefined;
        },
        load(id) {
          if (id === VIRTUAL_ENTRY) return runtimeSource;
          return undefined;
        },
      },
    ],
  });
  try {
    await bundle.write({ file: outFile, format: 'esm' });
  } finally {
    await bundle.close();
  }
}

function waitForReady(child: ChildProcess, getStderr: () => string, timeoutMs = 30_000): Promise<ReadySignal> {
  return new Promise<ReadySignal>((resolveReady, rejectReady) => {
    let buffer = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      fn();
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        const parsed = JSON.parse(trimmed) as ReadySignal;
        if (parsed.event === 'DURABLE_READY') {
          finish(() => resolveReady(parsed));
          return;
        }
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() =>
        rejectReady(new Error(`Child exited before DURABLE_READY (code=${code}, signal=${signal}): ${getStderr()}`)),
      );
    };
    const onError = (error: Error) => {
      finish(() => rejectReady(error));
    };
    const timer = setTimeout(() => {
      finish(() => rejectReady(new Error(`Timed out waiting for DURABLE_READY: ${getStderr()}`)));
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const seats = [
  { id: 'L1-0', workspaceId: 'head-office' },
  { id: 'L2-0', workspaceId: 'team-0', reportsTo: 'L1-0' },
  { id: 'L3-0', workspaceId: 'team-0', reportsTo: 'L2-0' },
  { id: 'L3-1', workspaceId: 'team-0', reportsTo: 'L2-0' },
];
const sessionWorkspace = new Map(seats.map(({ id, workspaceId }) => ['s-' + id, workspaceId]));
const main = (id: string): Actor => ({ sessionId: 's-' + id, main: true });
const total: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'follow-ups' };
const at = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'follow-ups' });
const answers = [{ questionIndex: 0, kind: 'option', answer: 'New' }];

it('keeps durable pending decisions and blockers intact across an abrupt child SIGKILL', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'po-objective-crash-'));
  cleanup.push(() => rmSync(workDir, { recursive: true, force: true }));
  const runtimePath = join(workDir, 'runtime.mjs');
  const dbDir = join(workDir, 'db');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dbDir, { recursive: true });

  await bundleChildRuntime(runtimePath);

  const child = spawn(process.execPath, [CHILD_SCRIPT, runtimePath, dbDir], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  });

  const ready = await waitForReady(child, () => stderr);
  expect(ready.pid).toBe(child.pid);
  expect(ready.totalValue).toBe(2);
  expect(ready.blockerIds).toHaveLength(2);
  expect(new Set(ready.blockerIds).size).toBe(2);

  // Terminate only the test-owned disposable child process abruptly after it signaled durable state.
  const exited = once(child, 'exit');
  expect(child.kill('SIGKILL')).toBe(true);
  const [exitCode, exitSignal] = (await exited) as [number | null, NodeJS.Signals | null];
  expect(exitCode).toBeNull();
  expect(exitSignal).toBe('SIGKILL');

  // Reopen the exact persisted SQLite file with the same admitted migrations.
  const clock = { now: ready.clockNow };
  const now = () => clock.now;
  const onError = vi.fn();
  const db = await createTestPoDb(join(dbDir, 'host.sqlite'));
  cleanup.push(() => db.close());
  const reopen = async (root: string) => {
    const { default: bundles, models } = await loadModule<{
      default: Parameters<typeof testNamespace>[1][];
      models: Parameters<typeof testNamespace>[2];
    }>(root + 'generated/migrations.ts');
    return testNamespace(db, bundles[0], models);
  };
  const chartDb = await reopen(NETWORK);
  const bookDb = await reopen(INTELLIGENCE);
  const feedbackDb = await reopen(FEEDBACK);

  const chart = await createPositionService({
    connection: chartDb,
    session: (sessionId: string) => {
      const workspaceId = sessionWorkspace.get(sessionId);
      return workspaceId === undefined
        ? undefined
        : {
            state: 'live',
            trusted: true,
            workspaceId,
          };
    },
    workspaces: () =>
      [...new Set(seats.map(({ workspaceId }) => workspaceId))].map((id) => ({
        id,
        home: id === 'head-office',
        available: true,
      })),
    onError,
    now,
  });
  const book = createObjectiveBook({ connection: bookDb, positions: () => chart, now });
  const duty = createDecisionDuty({ book, onError, now });
  const stopDuty = duty.follow(chart);
  const desk = await createBlockerDesk({ store: createBlockerStore({ database: feedbackDb, now }), onError, now });
  const stopDesk = desk.follow(chart);
  cleanup.push(async () => {
    stopDesk();
    stopDuty();
    duty.dispose();
    await desk.dispose();
    await chart.close();
  });

  await book.decisions.refresh();

  // No lost or duplicate decisions after hard crash and repeated refresh.
  const ownerWaiting = await book.decisions.waitingFor();
  expect(ownerWaiting).toHaveLength(1);
  expect(ownerWaiting[0]!.decisionId).toBe(ready.largeDecisionId);
  const leadWaiting = await book.decisions.waitingFor('L2-0');
  expect(leadWaiting).toHaveLength(1);
  expect(leadWaiting[0]!.decisionId).toBe(ready.smallDecisionId);
  await book.decisions.refresh();
  expect((await book.decisions.waitingFor()).map((item) => item.decisionId)).toEqual([ready.largeDecisionId]);
  expect((await book.decisions.waitingFor('L2-0')).map((item) => item.decisionId)).toEqual([ready.smallDecisionId]);

  // No lost or duplicate blockers after hard crash.
  const openBlockers = await desk.open();
  expect(openBlockers).toHaveLength(2);
  expect(new Set(openBlockers.map((item) => item.id))).toEqual(new Set(ready.blockerIds));
  expect(openBlockers.every((item) => item.lastSend?.asked?.positionId === 'L2-0')).toBe(true);

  // Accepted reading and unapproved target invariants survived.
  expect((await book.status(total)).value).toBe(2);
  expect((await book.read(at('L3-0')))?.target).toBe(10);
  expect((await book.read(at('L3-1')))?.target).toBe(10);

  // Pending decisions and blockers can still be resolved cleanly once after recovery.
  const small = leadWaiting[0]!;
  await book.decisions.decide(main('L2-0'), {
    decisionId: small.decisionId,
    itemRevision: small.itemRevision,
    digest: small.digest,
    answer: 'approve',
  });
  expect((await book.read(at('L3-0')))?.target).toBe(12);
  expect(await book.decisions.waitingFor('L2-0')).toEqual([]);
  const remaining = await book.decisions.waitingFor();
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.decisionId).toBe(ready.largeDecisionId);

  for (const blocker of openBlockers) {
    await desk.decide(main('L2-0'), blocker.id, blocker.revision, { state: 'answered', answers });
  }
  expect(await desk.open()).toEqual([]);
  expect(await desk.forOwner()).toEqual([]);

  // Finished daily review survived and unreviewed seats close accurately once the day ends.
  clock.now += 24 * 60 * 60_000;
  await book.reviews.closeDays();
  for (const { id } of seats) {
    const judged = (await book.reviews.days(id)).filter(({ day }) => day === '2026-12-22');
    expect(
      judged.map(({ outcome }) => outcome),
      id,
    ).toEqual([id === 'L3-0' ? 'reviewed' : 'missed']);
  }

  expect(onError).not.toHaveBeenCalled();
}, 60_000);
