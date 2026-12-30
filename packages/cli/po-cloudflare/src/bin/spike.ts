// Phase 0 workerd spike. Each route answers one question the M1 design depends on.
// Results are JSON: { ok, detail }. Driven by tests/spike.test.ts through Miniflare.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  createEnvConformance,
  createStorageConformance,
  type StorageConformanceAssertions,
} from '@agimon-ai/po-agent/testing';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { DurableObjectSqliteDatabase } from '@agimon-ai/po-persist/sqliteCloudflare';
import { Workspace } from '@cloudflare/computer';
import { createModels, normalizeContext } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { DurableObject } from 'cloudflare:workers';
import { Context, Effect, Layer } from 'effect';

import { createFileSystemCases } from '../../tests/fileSystemCases';
import { COMPUTER_MAX_FILE_BYTES, ComputerFileStore, RoutedFileStore } from '../composition/computerFileStore';
import { DO_MAX_FILE_BYTES, DoFileStore } from '../composition/doFileSystem';
import { DoExecutionEnv } from '../composition/platform';

interface Env {
  SPIKE: DurableObjectNamespace<SpikeObject>;
  STUB_ORIGIN: string;
}

const encode = (body: unknown) => JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
const text = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'application/json' },
  });

function fail(message: string): never {
  throw new Error(message);
}

const assertions: StorageConformanceAssertions = {
  ok: (value, message) => {
    if (!value) fail(message ?? 'expected truthy');
  },
  strictEqual: (a, b) => {
    if (!Object.is(a, b)) fail(`strictEqual: ${String(a)} !== ${String(b)}`);
  },
  deepEqual: (a, b) => {
    if (!isDeepStrictEqual(a, b)) fail(`deepEqual: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  },
  partialDeepEqual: (a, b) => {
    const check = (x: unknown, y: unknown): boolean => {
      if (y === null || typeof y !== 'object') return isDeepStrictEqual(x, y);
      if (x === null || typeof x !== 'object') return false;
      if (Array.isArray(y)) return Array.isArray(x) && y.every((v, i) => check(x[i], v));
      return Object.entries(y).every(([k, v]) => check((x as Record<string, unknown>)[k], v));
    };
    if (!check(a, b)) fail(`partialDeepEqual: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  },
  greaterThan: (a, b) => {
    if (!(a > b)) fail(`greaterThan: ${a} <= ${b}`);
  },
  rejects: async (operation, includes) => {
    try {
      await operation;
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes(includes))
        fail(`rejects: "${String(error)}" lacks "${includes}"`);
      return;
    }
    fail(`rejects: resolved, expected "${includes}"`);
  },
};

async function runCases(cases: readonly { name: string; run(): Promise<void> }[]): Promise<string> {
  const results: { name: string; ok: boolean; error?: string }[] = [];
  for (const c of cases) {
    try {
      await c.run();
      results.push({ name: c.name, ok: true });
    } catch (error) {
      results.push({ name: c.name, ok: false, error: String((error as Error)?.stack ?? error).slice(0, 600) });
    }
  }
  return encode({ total: results.length, names: results.map((r) => r.name), failed: results.filter((r) => !r.ok) });
}

export class SpikeObject extends DurableObject<Env> {
  /** Drops every table but the runtime's own, keeping Computer's `_vfs_*` bookkeeping in step with its `vfs_*` tables. */
  private wipe(): void {
    for (const { name } of this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND (name NOT LIKE '\\_%' ESCAPE '\\' OR name LIKE '\\_vfs%' ESCAPE '\\') AND name NOT LIKE 'sqlite_%'",
      )
      .toArray())
      this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS "${name}"`);
  }

  async conformance(): Promise<string> {
    return runCases(
      createStorageConformance({
        assertions,
        withStorage: async (use) => {
          this.wipe();
          const storage = await SqliteStorage.open(new DurableObjectSqliteDatabase(this.ctx.storage));
          await use(storage);
        },
      }),
    );
  }

  /** pi-durable's `ExecutionEnv` suite over `DoFileSystem`, without the shell cases, plus Po's own guards. */
  async fsConformance(): Promise<string> {
    const fresh = (): DoExecutionEnv => {
      this.wipe();
      const store = new DoFileStore(this.ctx.storage, 'conformance', { '/bundle/po-core/prompts/a.md': 'bundled' });
      return new DoExecutionEnv(store, '/workspace');
    };
    const suite = createEnvConformance({ assertions, symlinks: false, withEnv: async (use) => use(fresh()) }).filter(
      (c) => !/\bexec\b/u.test(c.name),
    );
    const guard = (name: string, run: (env: DoExecutionEnv) => Promise<void>) => ({ name, run: () => run(fresh()) });
    const code = (result: { ok: boolean; error?: { code: string } }) => (result.ok ? 'ok' : result.error!.code);
    return runCases([
      ...suite,
      ...createFileSystemCases(assertions, BACKGROUND_CONTEXT, async (use) => use(fresh())),
      guard('po: a path above the root is refused', async (env) => {
        assertions.strictEqual(
          code(await env.readTextFile('../../../etc/passwd', BACKGROUND_CONTEXT)),
          'permission_denied',
        );
        assertions.strictEqual(code(await env.writeFile('/../x', 'x', BACKGROUND_CONTEXT)), 'permission_denied');
      }),
      guard('po: files are capped at 1 MiB', async (env) => {
        assertions.strictEqual(
          code(await env.writeFile('big', new Uint8Array(DO_MAX_FILE_BYTES + 1), BACKGROUND_CONTEXT)),
          'invalid',
        );
        assertions.strictEqual(
          code(await env.writeFile('fits', new Uint8Array(DO_MAX_FILE_BYTES), BACKGROUND_CONTEXT)),
          'ok',
        );
        assertions.strictEqual(code(await env.appendFile('fits', 'x', BACKGROUND_CONTEXT)), 'invalid');
      }),
      guard('po: /bundle is read-only and readable', async (env) => {
        const read = await env.readTextFile('/bundle/po-core/prompts/a.md', BACKGROUND_CONTEXT);
        assertions.deepEqual(read, { ok: true, value: 'bundled' });
        assertions.strictEqual(
          code(await env.writeFile('/bundle/po-core/prompts/a.md', 'x', BACKGROUND_CONTEXT)),
          'permission_denied',
        );
        assertions.strictEqual(
          code(await env.remove('/bundle', { recursive: true }, BACKGROUND_CONTEXT)),
          'permission_denied',
        );
        assertions.strictEqual(
          code(await env.renameFile('/bundle/po-core/prompts/a.md', 'b.md', BACKGROUND_CONTEXT)),
          'permission_denied',
        );
        const listed = await env.listDir('/bundle/po-core', BACKGROUND_CONTEXT);
        assertions.deepEqual(listed.ok && listed.value.map((entry) => entry.name), ['prompts']);
      }),
      guard('po: files persist across store instances', async (env) => {
        assertions.strictEqual(code(await env.writeFile('kept.txt', 'kept', BACKGROUND_CONTEXT)), 'ok');
        const again = new DoExecutionEnv(new DoFileStore(this.ctx.storage, 'conformance'), '/workspace');
        assertions.deepEqual(await again.readTextFile('kept.txt', BACKGROUND_CONTEXT), { ok: true, value: 'kept' });
      }),
      guard('po: the shell is unavailable', async (env) => {
        assertions.strictEqual(code(await env.exec()), 'shell_unavailable');
      }),
      guard('po: renameFileExclusive and createFileExclusiveUnderRoot enforce single-tx confinement', async (env) => {
        // renameFileExclusive: publishes new target, refuses existing target without clobbering
        assertions.strictEqual(code(await env.writeFile('src.txt', 'v1', BACKGROUND_CONTEXT)), 'ok');
        assertions.deepEqual(await env.renameFileExclusive('src.txt', 'dst.txt', BACKGROUND_CONTEXT), {
          ok: true,
          value: true,
        });
        assertions.strictEqual(code(await env.writeFile('src2.txt', 'v2', BACKGROUND_CONTEXT)), 'ok');
        assertions.deepEqual(await env.renameFileExclusive('src2.txt', 'dst.txt', BACKGROUND_CONTEXT), {
          ok: true,
          value: false,
        });
        assertions.deepEqual(await env.readTextFile('dst.txt', BACKGROUND_CONTEXT), { ok: true, value: 'v1' });

        // Missing root -> not_found and root stays absent
        assertions.strictEqual(
          code(await env.createFileExclusiveUnderRoot('/missing-checkout', 'sub/a.txt', 'hello', BACKGROUND_CONTEXT)),
          'not_found',
        );
        assertions.deepEqual(await env.exists('/missing-checkout', BACKGROUND_CONTEXT), { ok: true, value: false });

        // not_directory root and ancestor -> not_directory
        assertions.strictEqual(code(await env.writeFile('/workspace/not-a-dir', 'file', BACKGROUND_CONTEXT)), 'ok');
        assertions.strictEqual(
          code(await env.createFileExclusiveUnderRoot('/workspace/not-a-dir', 'a.txt', 'hello', BACKGROUND_CONTEXT)),
          'not_directory',
        );
        assertions.strictEqual(
          code(await env.createFileExclusiveUnderRoot('/workspace', 'not-a-dir/a.txt', 'hello', BACKGROUND_CONTEXT)),
          'not_directory',
        );

        // /bundle read-only refusal -> permission_denied
        assertions.strictEqual(
          code(await env.createFileExclusiveUnderRoot('/bundle', 'po-core/new.txt', 'x', BACKGROUND_CONTEXT)),
          'permission_denied',
        );

        // Success emits watcher notifications and refuses existing target with ok(false)
        const watched: string[] = [];
        const watchResult = await env.watch(
          [{ path: '/workspace', recursive: true }],
          (change) => {
            if (change.kind === 'paths') watched.push(...change.paths);
          },
          BACKGROUND_CONTEXT,
        );
        if (!watchResult.ok) throw new Error('expected watch to succeed');
        const watcher = watchResult.value;
        assertions.deepEqual(
          await env.createFileExclusiveUnderRoot('/workspace', 'nested/ok.txt', 'good', BACKGROUND_CONTEXT),
          { ok: true, value: true },
        );
        await Promise.resolve();
        assertions.ok(
          watched.includes('/workspace/nested/ok.txt'),
          `expected watcher notification, got ${JSON.stringify(watched)}`,
        );
        assertions.deepEqual(
          await env.createFileExclusiveUnderRoot('/workspace', 'nested/ok.txt', 'overwrite', BACKGROUND_CONTEXT),
          { ok: true, value: false },
        );
        assertions.deepEqual(await env.readTextFile('/workspace/nested/ok.txt', BACKGROUND_CONTEXT), {
          ok: true,
          value: 'good',
        });

        // Forced failure after descendant dir insert rolls back cleanly with zero watcher notifications
        const beforeFailCount = watched.length;
        assertions.strictEqual(
          code(
            await env.createFileExclusiveUnderRoot(
              '/workspace',
              'rollback-dir/too-big.bin',
              new Uint8Array(DO_MAX_FILE_BYTES + 1),
              BACKGROUND_CONTEXT,
            ),
          ),
          'invalid',
        );
        await Promise.resolve();
        assertions.deepEqual(await env.exists('/workspace/rollback-dir', BACKGROUND_CONTEXT), {
          ok: true,
          value: false,
        });
        assertions.strictEqual(watched.length, beforeFailCount);
        await watcher.stop(BACKGROUND_CONTEXT);
      }),
    ]);
  }

  /** The same suites with `/workspace` in Computer's Workspace store and the rest in Po's table. */
  async routedFsConformance(): Promise<string> {
    const fresh = (): DoExecutionEnv => {
      this.wipe();
      const table = new DoFileStore(this.ctx.storage, 'conformance');
      const workspace = new ComputerFileStore(new Workspace({ storage: this.ctx.storage }).fs);
      return new DoExecutionEnv(new RoutedFileStore(table, [{ root: '/workspace', rows: workspace }]), '/workspace');
    };
    const suite = createEnvConformance({ assertions, symlinks: false, withEnv: async (use) => use(fresh()) }).filter(
      (c) => !/\bexec\b/u.test(c.name),
    );
    const guard = (name: string, run: (env: DoExecutionEnv) => Promise<void>) => ({ name, run: () => run(fresh()) });
    const code = (result: { ok: boolean; error?: { code: string } }) => (result.ok ? 'ok' : result.error!.code);
    return runCases([
      ...suite,
      ...createFileSystemCases(assertions, BACKGROUND_CONTEXT, async (use) => use(fresh())),
      guard('routed: sees agent directories created after a missing-path lookup', async (env) => {
        assertions.deepEqual(await env.exists('/workspace/.agents', BACKGROUND_CONTEXT), { ok: true, value: false });
        assertions.strictEqual((await env.listDir('/workspace/.agents', BACKGROUND_CONTEXT)).ok, false);
        assertions.strictEqual((await env.readTextFile('smoke.workflow.yml', BACKGROUND_CONTEXT)).ok, false);
        const before = await env.listDir('/workspace', BACKGROUND_CONTEXT);
        assertions.deepEqual(before.ok && before.value, []);
        const writer = new Workspace({ storage: this.ctx.storage }).fs;
        await writer.mkdir('/workspace/.agents', { recursive: true });
        await writer.writeFile('/workspace/.agents/staging-pong.md', 'agent fixture');
        await writer.writeFile('/workspace/smoke.workflow.yml', 'workflow fixture');
        assertions.deepEqual(await env.exists('/workspace/.agents', BACKGROUND_CONTEXT), { ok: true, value: true });
        const listed = await env.listDir('/workspace/.agents', BACKGROUND_CONTEXT);
        assertions.deepEqual(listed.ok && listed.value.map((row) => row.name), ['staging-pong.md']);
        const after = await env.listDir('/workspace', BACKGROUND_CONTEXT);
        assertions.deepEqual(after.ok && after.value.map((row) => row.name).sort(), ['.agents', 'smoke.workflow.yml']);
        assertions.deepEqual(await env.readTextFile('smoke.workflow.yml', BACKGROUND_CONTEXT), {
          ok: true,
          value: 'workflow fixture',
        });
        const reopened = new DoExecutionEnv(
          new RoutedFileStore(new DoFileStore(this.ctx.storage, 'conformance'), [
            { root: '/workspace', rows: new ComputerFileStore(new Workspace({ storage: this.ctx.storage }).fs) },
          ]),
          '/workspace',
        );
        assertions.deepEqual(await reopened.readTextFile('.agents/staging-pong.md', BACKGROUND_CONTEXT), {
          ok: true,
          value: 'agent fixture',
        });
      }),
      guard('routed: /workspace holds files past the table cap, up to its own', async (env) => {
        const big = new Uint8Array(DO_MAX_FILE_BYTES * 3).fill(9);
        assertions.strictEqual(code(await env.writeFile('big.bin', big, BACKGROUND_CONTEXT)), 'ok');
        const read = await env.readBinaryFile('big.bin', BACKGROUND_CONTEXT);
        assertions.strictEqual(read.ok && read.value.byteLength, big.byteLength);
        assertions.strictEqual(
          code(await env.writeFile('huge.bin', new Uint8Array(COMPUTER_MAX_FILE_BYTES + 1), BACKGROUND_CONTEXT)),
          'invalid',
        );
        const rows = this.ctx.storage.sql.exec<{ n: number }>(
          "SELECT count(*) AS n FROM po_fs_entries WHERE path LIKE '/workspace/%'",
        );
        assertions.strictEqual(rows.one().n, 0);
      }),
      guard('routed: moves cross between /workspace and /tmp, refusing a file too big for the table', async (env) => {
        assertions.strictEqual(code(await env.writeFile('/tmp/a/x.txt', 'x', BACKGROUND_CONTEXT)), 'ok');
        assertions.strictEqual(code(await env.renameFile('/tmp/a', '/workspace/a', BACKGROUND_CONTEXT)), 'ok');
        assertions.deepEqual(await env.readTextFile('/workspace/a/x.txt', BACKGROUND_CONTEXT), {
          ok: true,
          value: 'x',
        });
        assertions.strictEqual(code(await env.exists('/tmp/a', BACKGROUND_CONTEXT)), 'ok');
        assertions.deepEqual(await env.exists('/tmp/a', BACKGROUND_CONTEXT), { ok: true, value: false });
        await env.writeFile('/workspace/big.bin', new Uint8Array(DO_MAX_FILE_BYTES + 1), BACKGROUND_CONTEXT);
        assertions.strictEqual(
          code(await env.renameFile('/workspace/big.bin', '/tmp/big.bin', BACKGROUND_CONTEXT)),
          'invalid',
        );
      }),
      guard('routed: / lists /workspace beside the table directories', async (env) => {
        const listed = await env.listDir('/', BACKGROUND_CONTEXT);
        assertions.ok(
          listed.ok && listed.value.some((entry) => entry.path === '/workspace' && entry.kind === 'directory'),
        );
      }),
    ]);
  }
  async rollback(): Promise<string> {
    this.wipe();
    const db = new DurableObjectSqliteDatabase(this.ctx.storage);
    await db.exec('CREATE TABLE t (v INTEGER)');
    let rejected = '';
    try {
      await db.transaction(async (tx) => {
        await tx.run('INSERT INTO t (v) VALUES (?)', 1);
        await tx.run('INSERT INTO t (v) VALUES (?)', 2);
        throw new Error('boom');
      });
    } catch (error) {
      rejected = (error as Error).message;
    }
    const after = await db.get<{ n: number }>('SELECT count(*) AS n FROM t');
    // Commit path and queueing: an unrelated op issued during a transaction waits for it.
    const order: string[] = [];
    const tx = db.transaction(async (h) => {
      await h.run('INSERT INTO t (v) VALUES (?)', 10);
      await Effect.runPromise(Effect.sleep(20));
      order.push('tx');
    });
    const outside = db.run('INSERT INTO t (v) VALUES (?)', 11).then(() => order.push('outside'));
    await Promise.all([tx, outside]);
    const committed = await db.all<{ v: number }>('SELECT v FROM t ORDER BY v');
    return encode({ rejected, rowsAfterRollback: after?.n, order, committed: committed.map((r) => r.v) });
  }

  async types(): Promise<string> {
    this.wipe();
    const db = new DurableObjectSqliteDatabase(this.ctx.storage);
    const out: Record<string, unknown> = {};
    try {
      await db.exec('CREATE TABLE a (x INTEGER); CREATE TABLE b (y TEXT); INSERT INTO a VALUES (1);');
      out.multiStatementExec = (await db.get<{ x: number }>('SELECT x FROM a'))?.x === 1;
    } catch (error) {
      out.multiStatementExec = `error: ${String(error)}`;
    }
    await db.exec('CREATE TABLE v (i INTEGER, b BLOB, s TEXT)');
    await db.run('INSERT INTO v VALUES (?, ?, ?)', 42n, new Uint8Array([1, 2, 255]), 'hé');
    const row = await db.get<{ i: unknown; b: unknown; s: unknown }>('SELECT i, b, s FROM v');
    out.bigintIn = { value: row?.i, type: typeof row?.i };
    out.blobRoundTrip = row?.b instanceof Uint8Array && Array.from(row.b).join(',') === '1,2,255';
    out.text = row?.s;
    for (const size of [1_048_576, 1_572_864, 2_200_000]) {
      try {
        await db.run('INSERT INTO v (b) VALUES (?)', new Uint8Array(size));
        out[`blob_${size}`] = 'accepted';
      } catch (error) {
        out[`blob_${size}`] = `rejected: ${String(error).slice(0, 160)}`;
      }
    }
    for (const stmt of ['BEGIN', 'SAVEPOINT s1', 'PRAGMA journal_mode=WAL']) {
      try {
        this.ctx.storage.sql.exec(stmt);
        out[stmt] = 'allowed';
      } catch (error) {
        out[stmt] = `rejected: ${String(error).slice(0, 160)}`;
      }
    }
    return encode(out);
  }

  async persistWrite(value: string): Promise<void> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS p (v TEXT)');
    this.ctx.storage.sql.exec('INSERT INTO p VALUES (?)', value);
  }

  async persistRead(): Promise<string[]> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS p (v TEXT)');
    return this.ctx.storage.sql
      .exec<{ v: string }>('SELECT v FROM p')
      .toArray()
      .map((r) => r.v);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    server.addEventListener('message', (event) => {
      const data = event.data;
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      server.send(`echo:${new TextDecoder().decode(bytes)}`);
    });
    return new Response(null, { status: 101, webSocket: client });
  }
}

async function nodeCompat(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const probe = async (name: string, run: () => unknown) => {
    try {
      out[name] = await run();
    } catch (error) {
      out[name] = `error: ${String(error).slice(0, 160)}`;
    }
  };
  await probe('randomUUID', () => /^[0-9a-f-]{36}$/.test(randomUUID()));
  await probe('createHash', () => createHash('sha256').update('po').digest('hex').length === 64);
  await probe('createHmac', () => createHmac('sha256', 'k').update('po').digest('hex').length === 64);
  await probe('randomBytes', () => randomBytes(8).length === 8);
  await probe('timingSafeEqual', () => timingSafeEqual(Buffer.from('ab'), Buffer.from('ab')));
  await probe('isDeepStrictEqual', () => isDeepStrictEqual({ a: [1] }, { a: [1] }));
  await probe('Buffer', () => Buffer.from('hi').toString('base64') === 'aGk=');
  await probe('fileURLToPath', () => fileURLToPath('file:///a/b'));
  await probe('createPublicKey', async () => typeof (await import('node:crypto')).createPublicKey);
  await probe(
    'subtleTimingSafeEqual',
    () => typeof (crypto.subtle as unknown as { timingSafeEqual?: unknown }).timingSafeEqual,
  );
  // Does an fs import load silently under nodejs_compat? (decides how strict the bundle gate must be)
  await probe('nodeFsLoads', async () => {
    const fs = await import('node:fs/promises');
    try {
      await fs.writeFile('/tmp/po-spike.txt', 'x');
      return `loads; writeFile ok; readback=${await fs.readFile('/tmp/po-spike.txt', 'utf8')}`;
    } catch (error) {
      return `loads; write failed: ${String(error).slice(0, 120)}`;
    }
  });
  await probe('importMetaUrl', () => import.meta.url);
  return out;
}

async function libraries(env: Env): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const SpikeValue = Context.Service<{ readonly spike: true }, { readonly n: number }>('spike/value');
  out.effectInject = await Effect.runPromise(
    Effect.provide(
      Effect.map(SpikeValue, (value) => value),
      Layer.succeed(SpikeValue, { n: 7 }),
    ),
  );
  out.chordBackground = typeof BACKGROUND_CONTEXT;
  out.createModels = typeof createModels().getModel;
  const model = {
    id: 'stub-model',
    name: 'stub',
    api: 'openai-completions' as const,
    provider: 'stub',
    baseUrl: `${env.STUB_ORIGIN}/v1`,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 8192,
    maxTokens: 256,
  };
  let text = '';
  let terminal = '';
  const events = streamSimple(
    model as never,
    normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] } as never),
    {
      apiKey: 'stub-key',
    },
  );
  for await (const event of events) {
    if (event.type === 'text_delta') text += event.delta;
    if (event.type === 'done' || event.type === 'error')
      terminal = event.type === 'error' ? `error: ${JSON.stringify(event.error).slice(0, 300)}` : 'done';
  }
  out.piAiStream = { text, terminal };
  return out;
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const stub = env.SPIKE.get(env.SPIKE.idFromName(url.searchParams.get('id') ?? 'spike'));
    try {
      switch (url.pathname) {
        case '/s1/conformance':
          return text(await stub.conformance());
        case '/s1/fs-conformance':
          return text(await stub.fsConformance());
        case '/s1/routed-fs-conformance':
          return text(await stub.routedFsConformance());
        case '/s1/rollback':
          return text(await stub.rollback());
        case '/s1/types':
          return text(await stub.types());
        case '/s1/persist-write':
          await stub.persistWrite(url.searchParams.get('v') ?? '');
          return text(encode({ ok: true }));
        case '/s1/persist-read':
          return text(encode(await stub.persistRead()));
        case '/s2':
          return text(encode(await libraries(env)));
        case '/s3':
          return text(encode(await nodeCompat()));
        case '/s4':
          return stub.fetch(request);
        default:
          return text(encode({ error: 'not found' }), 404);
      }
    } catch (error) {
      return text(encode({ error: String((error as Error)?.stack ?? error) }), 500);
    }
  },
};
export default worker;
