/// <reference types="@cloudflare/workers-types" />
// Spike fixture: Computer's Workspace store beside Po's file table in one SQLite Durable Object, no container bound.
import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import {
  createScaffoldLibrary,
  createScaffoldNamespace,
  SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY,
} from '@agimon-ai/po-scaffold';
import { Workspace } from '@cloudflare/computer';
import { ContainerBackend, withWorkspaceContainer } from '@cloudflare/computer/backends/container';
import { DurableObject } from 'cloudflare:workers';

import { ComputerFileStore, RoutedFileStore } from '../../src/composition/computerFileStore';
import { DoFileStore } from '../../src/composition/doFileSystem';
import { createDurableObjectPlatform } from '../../src/composition/platform';

interface Env {
  COMPUTER: DurableObjectNamespace<ComputerSpike>;
}

export class ComputerSpike extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/scaffold-routed') {
        const table = new DoFileStore(this.ctx.storage, this.ctx.id.toString());
        const workspace = new Workspace({ storage: this.ctx.storage });
        const computerStore = new ComputerFileStore(workspace.fs);
        const routedStore = new RoutedFileStore(table, [{ root: '/workspace', rows: computerStore }]);
        const platform = createDurableObjectPlatform({
          storage: this.ctx.storage,
          objectId: this.ctx.id.toString(),
          files: routedStore,
        });
        const env = platform.env('/workspace');
        const signal = new AbortController().signal;

        // (a) public createScaffoldNamespace with real createScaffoldLibrary and absent /workspace returns 503 with recovery guidance and zero vfs_nodes mutations
        const library = createScaffoldLibrary({
          path: platform.path!,
          fs: env,
          workspaceRoot: '/workspace',
          directories: async () => ({ host: '/home/.po/scaffolds' }),
          packaged: () => [
            {
              origin: 'builtin',
              owner: '@agimon-ai/po-scaffold',
              source: {
                id: 'documents',
                label: 'Documents',
                description: '',
                readTemplate: async (file) =>
                  file === 'scaffold.yaml'
                    ? 'boilerplate:\n  - name: report\n    includes: [report.md]\nfeatures: []\n'
                    : '# Report',
              },
            },
          ],
        });
        const namespace = createScaffoldNamespace({
          path: platform.path!,
          sessionId: 's1',
          signal,
          library,
          workspaceRoot: '/workspace',
          fs: env,
          ...(platform.confinedWrite ? { confinedWrite: platform.confinedWrite } : {}),
          assertAvailable: () => undefined,
        });
        const members = namespace.bind({ sessionId: 's1', signal, onDispose: () => undefined }) as Record<
          string,
          (input?: unknown) => Promise<unknown>
        >;
        let publicError = '';
        try {
          await members.create!({ set: 'documents', boilerplate: 'report', variables: {} });
        } catch (err) {
          publicError = err instanceof Error ? err.message : String(err);
        }
        const workspaceAbsentAfterPublic = await workspace.fs
          .stat('/workspace')
          .then(() => false)
          .catch(() => true);

        // (b) direct confinedWrite under routed /workspace returns raw 503 with zero mutations
        let directStatus = 0;
        try {
          await platform.confinedWrite!.write('/workspace', 'sub/file.txt', 'hello');
        } catch (err) {
          directStatus = err instanceof ArtifactAccessError ? err.status : -1;
        }

        // (c) scaffoldLibrary save over DoExecutionEnv(RoutedFileStore + ComputerFileStore) succeeds
        await library.save(
          {
            scope: 'workspace',
            id: 'team-notes',
            label: 'Team notes',
            description: 'Notes',
            files: {
              'scaffold.yaml': 'boilerplate:\n  - name: note\n    includes: [note.md]\nfeatures: []\n',
              'note.md': '# Note',
            },
          },
          signal,
        );
        const savedList = await library.list(signal);

        return Response.json({
          publicHas503Code: publicError.includes('scaffold_destination_unavailable'),
          publicHasRecovery: publicError.includes(SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY),
          workspaceAbsentAfterPublic,
          directStatus,
          savedSetIds: savedList.map((s) => s.id).sort(),
        });
      }

      new DoFileStore(this.ctx.storage, this.ctx.id.toString());
      const workspace = new Workspace({ storage: this.ctx.storage });
      const fs = workspace.fs;
      await fs.mkdir('/workspace/src', { recursive: true });
      await fs.writeFile('/workspace/src/a.txt', 'hello');
      const big = new Uint8Array(3 * 1024 * 1024).fill(7);
      const key = '/workspace/big.bin';
      big[2] = 0;
      big[3] = 255;
      big[524288] = 8;
      big[1048576] = 9;
      await fs.writeFile(key, big);
      const rows = new ComputerFileStore(fs);
      const row = await rows.get(key);
      if (!row?.vfsRev) throw new Error('Missing VFS revision');
      rows.load = async () => {
        throw new Error('Unexpected materialization');
      };
      const slice = await rows.openRange(row, 1, 1048576);
      if (
        slice.length !== 1048576 ||
        slice[0] !== 7 ||
        slice[1] !== 0 ||
        slice[2] !== 255 ||
        slice[524287] !== 8 ||
        slice[1048575] !== 9
      )
        throw new Error('Incorrect cross-chunk VFS range');
      if ((await rows.openRange(row, row.size, 0)).length) throw new Error('Expected empty range');
      for (const [offset, length] of [
        [0, 1048577],
        [-1, 1],
        [0, 0.5],
        [row.size, 1],
      ] as const) {
        try {
          await rows.openRange(row, offset, length);
          throw new Error('Invalid range accepted');
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
        }
      }
      const other = new Workspace({ storage: this.ctx.storage }).fs;
      await other.rm(key);
      await other.writeFile(key, big);
      try {
        await rows.openRange(row, 0, 1);
        throw new Error('Read identical replacement');
      } catch (error) {
        if ((error as { code?: string }).code !== 'ESTALE') throw error;
      }
      const table = new DoFileStore(this.ctx.storage, this.ctx.id.toString());
      const routed = new RoutedFileStore(table, [{ root: '/workspace', rows }]);
      await table.put('/tmp', 'directory', null);
      await routed.move('/workspace/src', '/tmp/src');
      if ((await rows.get('/workspace/src')) || table.get('/tmp/src/a.txt')?.size !== 5)
        throw new Error('Failed local directory transfer');
      await routed.move('/tmp/src', '/workspace/src');
      const tables = this.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .toArray()
        .map((row) => row.name as string);
      return Response.json({
        text: await fs.readFile('/workspace/src/a.txt', 'utf8'),
        bigSize: (await fs.stat('/workspace/big.bin')).size,
        entries: (await fs.readdir('/workspace')).map((entry) => entry.name).sort(),
        poTable: tables.includes('po_fs_entries'),
        vfsTable: tables.includes('vfs_nodes'),
        hasContainerHost: typeof (this as { getWorkspaceContainer?: unknown }).getWorkspaceContainer === 'function',
        // computerd's callback without the object's secret, and an outbound request without the gateway token.
        callbackWithoutSecret: (
          await new ContainerBackend({
            container: () => this,
            workspace: { binding: 'COMPUTER', id: this.ctx.id.toString() },
          }).handleFetch(new Request('http://computer.internal/api', { headers: { upgrade: 'websocket' } }))
        ).status,
      });
    } catch (error) {
      return Response.json({ error: String(error), stack: error instanceof Error ? error.stack : '' }, { status: 500 });
    }
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.COMPUTER.get(env.COMPUTER.idFromName(crypto.randomUUID())).fetch(request);
  },
};
export default worker;
