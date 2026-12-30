import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type OpenSessionRecord } from '@agimon-ai/po-core/history';
import { createPoDb, migrationRunner, PO_DB_FILE } from '@agimon-ai/po-db';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { createRegistryStore } from '@agimon-ai/po-registry';
import registryMigrations from '@agimon-ai/po-registry/extensions/migrations.sqlite';
import registryModels from '@agimon-ai/po-registry/extensions/models.sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createOpenSessionRegistry } from '../../src/builders/server/openSessionRegistry';
import { openStoppedRegistry } from '../../src/builders/server/sandboxOfflineRegistry';

const validation = vi.hoisted(() => ({ invalid: new Set<string>() }));
vi.mock('@agimon-ai/po-host-node', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agimon-ai/po-host-node')>();
  return {
    ...original,
    // A real durable database is not needed to test the handover: the file name says whether it validates.
    validateDurableSessionFile: (file: string) => {
      if (validation.invalid.has(path.basename(file, '.sqlite'))) throw new Error('Unsupported durable SQLite schema');
    },
  };
});

const {
  clearStaleLocks,
  createSandboxSessionHandoff,
  importRecords,
  moveEntries,
  sandboxSessionHome,
  selectSessionEntries,
} = await import('../../src/builders/server/sandboxSessionHandoff');
type HandoffProvider = import('../../src/builders/server/sandboxSessionHandoff').HandoffProvider;

const roots: string[] = [];
const handles: Awaited<ReturnType<typeof openStoppedRegistry>>[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  validation.invalid.clear();
});

function temp(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-handoff-')));
  roots.push(root);
  return root;
}

function write(file: string, content = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const durable = (agentDir: string, name: string) => path.join(agentDir, 'server', 'sessions', 'durable-v1', name);

/** A Po home holding session s1 beside session s2 and everything that is shared. */
function plantHome(poHome: string, sessionId = 's1'): void {
  const agentDir = path.join(poHome, 'agent');
  for (const id of [sessionId, 's2']) {
    write(durable(agentDir, `${id}.sqlite`), id);
    write(durable(agentDir, `${id}.sqlite-wal`));
    write(durable(agentDir, `${id}.sqlite-shm`));
    write(path.join(poHome, 'session', 'delivery', `${id}.sqlite`));
    write(path.join(agentDir, 'po-artifacts', id, 'image.png'));
    write(path.join(agentDir, 'po-plan', `${hash(id)}.json`));
    write(path.join(agentDir, 'po-file-edit', `${hash('/cwd')}-${hash(id)}.jsonl`));
    write(path.join(agentDir, 'po-task', `${id}.json`));
  }
  write(durable(agentDir, `${sessionId}.sqlite.po-v4.lock`));
  write(path.join(agentDir, 'po-task', `${sessionId}.json.po-v4.lock`));
  write(path.join(agentDir, 'auth.json'));
  write(path.join(agentDir, 'models.json'));
  write(path.join(agentDir, 'server', 'open-sessions.json'), '[]');
  write(path.join(agentDir, 'server', 'workspaces.json'), '[]');
  write(path.join(poHome, 'session', 'groups.sqlite'));
  write(path.join(agentDir, 'po-file-edit', 'blobs', 'abc'));
  // Not a package folder: never searched.
  write(path.join(agentDir, 'other', sessionId));
}

describe('selectSessionEntries', () => {
  it('selects only the session own entries, never shared state or locks', async () => {
    const poHome = temp();
    plantHome(poHome);
    const selected = (await selectSessionEntries(path.join(poHome, 'agent'), poHome, 's1')).map(
      (entry) => `${entry.base}:${entry.relative}`,
    );
    expect(selected.sort()).toEqual(
      [
        'agentDir:server/sessions/durable-v1/s1.sqlite',
        'agentDir:server/sessions/durable-v1/s1.sqlite-wal',
        'agentDir:server/sessions/durable-v1/s1.sqlite-shm',
        'poHome:session/delivery/s1.sqlite',
        'agentDir:po-artifacts/s1',
        `agentDir:po-plan/${hash('s1')}.json`,
        `agentDir:po-file-edit/${hash('/cwd')}-${hash('s1')}.jsonl`,
        'agentDir:po-task/s1.json',
      ].sort(),
    );
  });

  it('selects nothing for an id that could escape its folder', async () => {
    const poHome = temp();
    plantHome(poHome);
    expect(await selectSessionEntries(path.join(poHome, 'agent'), poHome, '../agent')).toEqual([]);
    expect(await selectSessionEntries(path.join(poHome, 'agent'), poHome, '')).toEqual([]);
  });
});

describe('moveEntries', () => {
  it('renames a file or folder into place', async () => {
    const root = temp();
    write(path.join(root, 'from', 'dir', 'a.txt'), 'a');
    expect(await moveEntries(path.join(root, 'from', 'dir'), path.join(root, 'to', 'dir'))).toEqual({
      moved: [path.join(root, 'to', 'dir')],
      skipped: [],
    });
    expect(fs.readFileSync(path.join(root, 'to', 'dir', 'a.txt'), 'utf8')).toBe('a');
    expect(fs.existsSync(path.join(root, 'from', 'dir'))).toBe(false);
  });

  it('skips a name that exists at the target, a symbolic link, one inside a folder, and a non-regular entry', async () => {
    const root = temp();
    write(path.join(root, 'from', 'taken'), 'mine');
    write(path.join(root, 'to', 'taken'), 'theirs');
    fs.symlinkSync('/etc/hosts', path.join(root, 'from', 'link'));
    write(path.join(root, 'from', 'dir', 'ok'));
    fs.symlinkSync('/etc', path.join(root, 'from', 'dir', 'escape'));
    execFileSync('mkfifo', [path.join(root, 'from', 'pipe')]);
    for (const name of ['taken', 'link', 'dir', 'pipe']) {
      const outcome = await moveEntries(path.join(root, 'from', name), path.join(root, 'to', name));
      expect(outcome.moved).toEqual([]);
      expect(outcome.skipped).toHaveLength(1);
    }
    expect(fs.readFileSync(path.join(root, 'to', 'taken'), 'utf8')).toBe('theirs');
    expect(fs.lstatSync(path.join(root, 'from', 'link')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, 'to', 'dir'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'to', 'pipe'))).toBe(false);
    // A missing source is nothing to do.
    expect(await moveEntries(path.join(root, 'from', 'none'), path.join(root, 'to', 'none'))).toEqual({
      moved: [],
      skipped: [],
    });
  });
});

describe('clearStaleLocks', () => {
  it('deletes lock leases and their recovery files at any depth, and leaves links and data', async () => {
    const root = temp();
    write(path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite'));
    write(path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite.po-v4.lock'));
    write(path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite.po-v4.lock.recovery'));
    write(path.join(root, 'session', 'groups.sqlite.po-v4.lock'));
    write(path.join(root, 'outside.po-v4.lock'));
    fs.symlinkSync(path.join(root, 'outside.po-v4.lock'), path.join(root, 'agent', 'linked.po-v4.lock'));
    const removed = await clearStaleLocks(path.join(root, 'agent'));
    expect(removed.sort()).toEqual(
      [
        path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite.po-v4.lock'),
        path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite.po-v4.lock.recovery'),
      ].sort(),
    );
    expect(fs.existsSync(path.join(root, 'agent', 'server', 'sessions', 'durable-v1', 's1.sqlite'))).toBe(true);
    expect(fs.lstatSync(path.join(root, 'agent', 'linked.po-v4.lock')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, 'outside.po-v4.lock'))).toBe(true);
  });
});

describe('importRecords', () => {
  const record = (sessionId: string, cwd: string, workspaceId = 'w1'): OpenSessionRecord => ({
    sessionId,
    workspaceId,
    cwd,
    name: sessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('keeps records of the workspace inside its root, and lists those whose folder is gone as unresumable', async () => {
    const root = temp();
    fs.mkdirSync(path.join(root, 'sub'));
    const result = await importRecords(
      [
        record('root', root),
        record('sub', path.join(root, 'sub')),
        record('other-workspace', root, 'w2'),
        record('outside', path.join(root, '..', 'elsewhere')),
        record('sibling', `${root}-sibling`),
        record('worktree', path.join(root, 'gone')),
      ],
      { id: 'w1', root },
    );
    expect(result.records.map((entry) => entry.sessionId)).toEqual(['root', 'sub', 'worktree']);
    expect(result.unresumable).toEqual(['worktree']);
  });
});

/** A provider double that records its calls and what `P` held at each. */
function provider(
  sandboxHome: string,
  events: string[],
  probe: (event: string) => void | Promise<void> = () => undefined,
) {
  return {
    id: 'container',
    sessionHome: vi.fn(async () => sandboxHome),
    start: vi.fn(async () => {
      await probe('start');
      events.push('start');
    }),
    stop: vi.fn(async () => {
      await probe('stop');
      events.push('stop');
    }),
  } satisfies HandoffProvider;
}

async function fixture(options: { live?: readonly string[] } = {}) {
  const root = temp();
  const hostHome = path.join(root, 'home', '.po');
  const sandboxHome = path.join(hostHome, 'sandboxes', 'w1');
  fs.mkdirSync(sandboxHome, { recursive: true });
  const workspace = { id: 'w1', root: path.join(root, 'repo') };
  fs.mkdirSync(workspace.root);
  const host = sandboxSessionHome(hostHome);
  const db = createPoDb({ database: await openNodeSqliteDatabase(path.join(hostHome, ...PO_DB_FILE)) });
  await migrationRunner(db, [
    {
      ownerPackage: '@agimon-ai/po-registry',
      required: true,
      contributions: registryMigrations,
      models: registryModels,
    },
  ]).apply();
  const home = {
    registry: createRegistryStore(db, host.agentDir),
    sessions: createOpenSessionRegistry(),
    close: () => db.close(),
  };
  await home.sessions.hydrate(home.registry.sessions, host.agentDir);
  handles.push(home);
  const openSessions = home.sessions;
  const notices: string[] = [];
  const live = new Set(options.live ?? []);
  const build = () =>
    createSandboxSessionHandoff({
      host,
      openSessions,
      savedSessionIds: async () =>
        fs
          .readdirSync(path.join(host.agentDir, 'server', 'sessions', 'durable-v1'))
          .filter((name) => name.endsWith('.sqlite'))
          .map((name) => name.slice(0, -'.sqlite'.length))
          .filter((id) => !live.has(id)),
      isLive: (sessionId) => live.has(sessionId),
      registry: () => home.registry,
      homeScope: host.agentDir,
      workspace: () => workspace,
      onNotice: (text) => notices.push(text),
    });
  const record = (sessionId: string, cwd = workspace.root): OpenSessionRecord => ({
    sessionId,
    workspaceId: 'w1',
    cwd,
    name: sessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  return {
    root,
    host,
    sandbox: sandboxSessionHome(sandboxHome),
    sandboxHome,
    workspace,
    openSessions,
    sandboxRecords: async () => {
      const box = await openStoppedRegistry(sandboxHome);
      try {
        for (const row of await box.registry.sessions.list()) expect(row.homeScope).toBe('sandbox');
        return box.sessions.list();
      } finally {
        await box.close();
      }
    },
    handoff: build(),
    build,
    transfers: home.registry.transfers,
    notices,
    live,
    record,
  };
}

describe('switching a workspace on', () => {
  it('moves saved host sessions and writes their records into P before the sandbox starts', async () => {
    const t = await fixture({ live: ['live1'] });
    for (const id of ['s1', 'live1']) write(durable(t.host.agentDir, `${id}.sqlite`), id);
    write(durable(t.host.agentDir, 's2.sqlite'), 's2');
    write(path.join(t.host.agentDir, 'po-artifacts', 's1', 'a.png'));
    await t.openSessions.add(t.record('s1'));
    await t.openSessions.add(t.record('live1'));
    await t.openSessions.add({ ...t.record('other'), workspaceId: 'w2' });
    const events: string[] = [];
    const seen: Record<string, unknown> = {};
    const box = provider(t.sandboxHome, events, async (event) => {
      if (event !== 'start') return;
      seen.files = fs.readdirSync(durable(t.sandbox.agentDir, '')).sort();
      seen.records = (await t.sandboxRecords()).map((entry) => entry.sessionId);
      seen.hostRecords = t.openSessions.list().map((entry) => entry.sessionId);
    });
    await t.handoff.switchOn(t.workspace, box);

    // Nothing ran while P was written: the sandbox was stopped first and started last.
    expect(events).toEqual(['stop', 'start']);
    expect(box.start).toHaveBeenCalledWith(t.workspace);
    expect(seen).toEqual({ files: ['s1.sqlite', 's2.sqlite'], records: ['s1'], hostRecords: ['live1', 'other'] });
    expect(fs.existsSync(path.join(t.sandbox.agentDir, 'po-artifacts', 's1', 'a.png'))).toBe(true);
    // The live host session stays on the host until it closes.
    expect(fs.existsSync(durable(t.host.agentDir, 'live1.sqlite'))).toBe(true);
  });
});

describe('switching a workspace off', () => {
  it('stops the sandbox before moving anything, then takes back valid sessions and their records', async () => {
    const t = await fixture();
    plantHome(t.sandboxHome, 'c1');
    write(durable(t.sandbox.agentDir, 'bad.sqlite'), 'bad');
    validation.invalid.add('bad');
    const offline = await openStoppedRegistry(t.sandboxHome);
    const records = offline.sessions;
    await records.add(t.record('c1'));
    await records.add(t.record('bad'));
    await records.add(t.record('tree', '/po-home/git/worktrees/x'));
    await offline.close();
    const events: string[] = [];
    let atStop: boolean | undefined;
    const box = provider(t.sandboxHome, events, async (event) => {
      if (event === 'stop') atStop = fs.existsSync(durable(t.sandbox.agentDir, 'c1.sqlite'));
    });
    await t.handoff.switchOff(t.workspace, box);

    expect(events).toEqual(['stop']);
    expect(atStop).toBe(true);
    expect(box.start).not.toHaveBeenCalled();
    expect(fs.readFileSync(durable(t.host.agentDir, 'c1.sqlite'), 'utf8')).toBe('c1');
    expect(fs.existsSync(path.join(t.host.agentDir, 'po-artifacts', 'c1', 'image.png'))).toBe(true);
    expect(fs.existsSync(path.join(t.host.poHome, 'session', 'delivery', 'c1.sqlite'))).toBe(true);
    // The stale lock went before the move; shared files stay in P.
    expect(fs.existsSync(durable(t.sandbox.agentDir, 'c1.sqlite.po-v4.lock'))).toBe(false);
    expect(fs.existsSync(durable(t.host.agentDir, 'c1.sqlite.po-v4.lock'))).toBe(false);
    for (const shared of ['auth.json', 'models.json', 'server/workspaces.json'])
      expect(fs.existsSync(path.join(t.sandbox.agentDir, shared))).toBe(true);
    expect(fs.existsSync(path.join(t.host.agentDir, 'auth.json'))).toBe(false);
    expect(fs.existsSync(path.join(t.sandboxHome, 'session', 'groups.sqlite'))).toBe(true);
    // Only the valid record of this workspace inside its root is imported; the worktree one stays history.
    expect(t.openSessions.list().map((entry) => entry.sessionId)).toEqual(['c1']);
    expect(t.notices.some((text) => text.includes('bad') && text.includes('not readable'))).toBe(true);
    expect((await t.sandboxRecords()).map((entry) => entry.sessionId)).toEqual([]);
  });

  it('skips a planted symbolic link in P', async () => {
    const t = await fixture();
    write(durable(t.sandbox.agentDir, 'c1.sqlite'), 'c1');
    write(path.join(t.root, 'secret'), 'secret');
    fs.mkdirSync(path.join(t.sandbox.agentDir, 'po-artifacts'), { recursive: true });
    fs.symlinkSync(path.join(t.root, 'secret'), path.join(t.sandbox.agentDir, 'po-artifacts', 'c1'));
    await t.handoff.switchOff(t.workspace, provider(t.sandboxHome, []));
    expect(fs.existsSync(path.join(t.host.agentDir, 'po-artifacts', 'c1'))).toBe(false);
    expect(fs.lstatSync(path.join(t.sandbox.agentDir, 'po-artifacts', 'c1')).isSymbolicLink()).toBe(true);
    expect(t.notices.some((text) => text.includes('symbolic link'))).toBe(true);
  });
});

describe('a live host session closing in a sandboxed workspace', () => {
  it('moves its files and has the sandbox adopt it when it stays dormant', async () => {
    const t = await fixture();
    write(durable(t.host.agentDir, 'h1.sqlite'), 'h1');
    await t.openSessions.add(t.record('h1'));
    await t.handoff.sessionClosed('h1', 'w1', true, provider(t.sandboxHome, []));
    expect(fs.existsSync(durable(t.sandbox.agentDir, 'h1.sqlite'))).toBe(true);
    expect((await t.sandboxRecords()).map((r) => r.sessionId)).toEqual(['h1']);
    expect(t.openSessions.list()).toEqual([]);
    // Its removal now goes to the sandbox.
    expect(t.handoff.handedOff('h1')).toBe('w1');
  });

  it('only moves the files of a session closed for good', async () => {
    const t = await fixture();
    write(durable(t.host.agentDir, 'h1.sqlite'), 'h1');
    await t.handoff.sessionClosed('h1', 'w1', false, provider(t.sandboxHome, []));
    expect(fs.existsSync(durable(t.sandbox.agentDir, 'h1.sqlite'))).toBe(true);
    expect(await t.sandboxRecords()).toEqual([]);
  });
});
describe.each(['switchOn', 'switchOff'] as const)('%s recovery', (direction) => {
  it.each(['dest_committed', 'completed'])('resumes after interruption before %s', async (state) => {
    const t = await fixture();
    const box = provider(t.sandboxHome, []);
    const outbound = direction === 'switchOn';
    const [from, to] = outbound ? [t.host, t.sandbox] : [t.sandbox, t.host];
    for (const suffix of ['', '-wal', '-shm']) write(durable(from.agentDir, 's1.sqlite' + suffix));
    if (outbound) await t.openSessions.add(t.record('s1'));
    else {
      const db = await openStoppedRegistry(t.sandboxHome);
      try {
        await db.sessions.add(t.record('s1'));
      } finally {
        await db.close();
      }
    }
    const update = t.transfers.update;
    const fail = vi.spyOn(t.transfers, 'update').mockImplementation(async (row, expected) => {
      if (row.state === state) throw new Error('interrupted');
      return update(row, expected);
    });
    await expect(t.handoff[direction](t.workspace, box)).rejects.toThrow('interrupted');
    fail.mockRestore();
    const restarted = t.build();
    await restarted.hydrate();
    expect(restarted.isTransferring('s1')).toBe(true);
    await restarted[direction](t.workspace, box);
    expect(restarted.isTransferring('s1')).toBe(false);
    expect((await t.transfers.list()).map((r) => r.state)).toEqual(['completed']);
    expect((await t.sandboxRecords()).length).toBe(outbound ? 1 : 0);
    expect(t.openSessions.list().length).toBe(outbound ? 0 : 1);
    for (const suffix of ['', '-wal', '-shm'])
      expect(fs.existsSync(durable(to.agentDir, 's1.sqlite' + suffix))).toBe(true);
  });
});

it('refuses a sandbox database linked to the host database before moving files', async () => {
  const t = await fixture();
  const file = durable(t.host.agentDir, 's1.sqlite');
  write(file);
  fs.symlinkSync(path.join(t.host.poHome, 'db'), path.join(t.sandboxHome, 'db'));
  const box = provider(t.sandboxHome, []);
  await expect(t.handoff.switchOn(t.workspace, box)).rejects.toThrow('Unsafe sandbox database path');
  expect(box.start).not.toHaveBeenCalled();
  expect(fs.existsSync(file)).toBe(true);
});

it('does not delete a reopened source generation during replay', async () => {
  const t = await fixture();
  const box = provider(t.sandboxHome, []);
  write(durable(t.host.agentDir, 's1.sqlite'));
  await t.openSessions.add(t.record('s1'));
  const fail = vi.spyOn(t.transfers, 'update').mockRejectedValueOnce(new Error('interrupted'));
  await expect(t.handoff.switchOn(t.workspace, box)).rejects.toThrow('interrupted');
  fail.mockRestore();
  await t.openSessions.remove('s1');
  await t.openSessions.add(t.record('s1'));
  const current = t.openSessions.get('s1');
  const restarted = t.build();
  await restarted.hydrate();
  await expect(restarted.retry(t.workspace, box)).rejects.toThrow('Stale transfer');
  expect(t.openSessions.get('s1')).toBe(current);
  expect(box.start).not.toHaveBeenCalled();
});
