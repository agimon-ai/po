import type { FileLinkSource, SlotDeclaration, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetFileProbes } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/filesApi';
import { files, filesChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/filesStore';
import { revealRange } from '../../src/extensions/workspaces/sessions/(frontend)/file-links/_components/FilePreviewPanel';
import {
  fileLinks,
  splitLineReference,
} from '../../src/extensions/workspaces/sessions/(frontend)/file-links/_lib/fileLinks';

const probe = vi.hoisted(() => ({
  statuses: new Map<string, number>(),
  calls: [] as { path: string; range: string | undefined }[],
  pending: [] as (() => void)[],
  hold: false,
}));

vi.mock('../../generated/client', () => ({
  api: {
    session: () => ({
      file: Object.assign(
        async (input: { query: { path: string }; headers?: Record<string, string> }) => {
          probe.calls.push({ path: input.query.path, range: input.headers?.Range });
          if (probe.hold) await new Promise<void>((resolve) => probe.pending.push(resolve));
          const status = probe.statuses.get(input.query.path) ?? 404;
          return { ok: status < 400, status, error: '', data: undefined };
        },
        { url: () => '/file' },
      ),
    }),
  },
}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * What a message may link to.
 *
 * The rule is deliberately narrow: a path this session recorded a change to,
 * spelled the way the file list holds it. Everything else a message quotes in
 * backticks stays plain text, because a link that opens an error is worse than
 * no link.
 */

const SESSION = 's1';

const item = (relPath: string) => ({
  path: `/repo/${relPath}`,
  relPath,
  tool: 'edit' as const,
  at: 10,
  count: 1,
  diffable: true,
});

beforeEach(() => {
  files.reset();
  resetFileProbes();
  probe.statuses.clear();
  probe.calls.length = 0;
  probe.pending.length = 0;
  probe.hold = false;
  filesChannel.apply(SESSION, filesChannel.parse({ items: [item('src/app.ts'), item('docs/README.md')] })!);
});

describe('fileLinks', () => {
  it('opens the same tab the activity row does, by relative path', () => {
    const tab = fileLinks.resolve(SESSION, 'src/app.ts');
    expect(tab?.label).toBe('app.ts');
  });

  it('takes the absolute path the file list holds', () => {
    expect(fileLinks.resolve(SESSION, '/repo/docs/README.md')).toBeDefined();
  });

  it('drops a line reference before matching', () => {
    expect(fileLinks.resolve(SESSION, 'src/app.ts:42')).toBeDefined();
    expect(fileLinks.resolve(SESSION, 'src/app.ts:42:9')).toBeDefined();
  });

  it('carries a line reference to the tab as a reveal', () => {
    expect(fileLinks.resolve(SESSION, 'src/app.ts:42')?.reveal).toEqual({ line: 42 });
    expect(fileLinks.resolve(SESSION, 'src/app.ts:42:9')?.reveal).toEqual({ line: 42, column: 9 });
    expect(fileLinks.resolve(SESSION, 'src/app.ts')?.reveal).toBeUndefined();
    expect(splitLineReference('src/app.ts:0')).toEqual({ path: 'src/app.ts' });
  });

  it('resolves a bare name only when one recorded file carries it', () => {
    expect(fileLinks.resolve(SESSION, 'app.ts:3')?.label).toBe('app.ts');
    filesChannel.apply(SESSION, { items: [item('src/app.ts'), item('web/app.ts')] });
    expect(fileLinks.resolve(SESSION, 'app.ts')).toBeUndefined();
  });

  it('resolves an unchanged path once a ranged probe finds it, and updates the fingerprint', async () => {
    probe.statuses.set('src/found.ts', 206);
    probe.statuses.set('src/empty.ts', 416);
    probe.statuses.set('src/full.ts', 200);
    const before = fileLinks.fingerprint(SESSION);
    let notified = 0;
    const unsubscribe = fileLinks.subscribe(() => {
      notified += 1;
    });
    expect(fileLinks.resolve(SESSION, 'src/found.ts:7')).toBeUndefined();
    fileLinks.resolve(SESSION, 'src/empty.ts');
    fileLinks.resolve(SESSION, 'src/full.ts');
    await settle();
    unsubscribe();
    expect(notified).toBeGreaterThan(0);
    expect(fileLinks.fingerprint(SESSION)).not.toBe(before);
    const tab = fileLinks.resolve(SESSION, 'src/found.ts:7');
    expect(tab?.id.endsWith('-preview')).toBe(true);
    expect(tab?.reveal).toEqual({ line: 7 });
    expect(fileLinks.resolve(SESSION, 'src/empty.ts')).toBeDefined();
    expect(fileLinks.resolve(SESSION, 'src/full.ts')).toBeDefined();
    expect(probe.calls.every((call) => call.range === 'bytes=0-0')).toBe(true);
  });

  it('keeps 403 and 404 plain and asks once per path', async () => {
    probe.statuses.set('src/secret.ts', 403);
    fileLinks.resolve(SESSION, 'src/secret.ts');
    fileLinks.resolve(SESSION, 'src/gone.ts');
    await settle();
    expect(fileLinks.resolve(SESSION, 'src/secret.ts')).toBeUndefined();
    expect(fileLinks.resolve(SESSION, 'src/gone.ts')).toBeUndefined();
    expect(probe.calls.map((call) => call.path)).toEqual(['src/secret.ts', 'src/gone.ts']);
  });

  it('never probes text that is not shaped like a relative path', async () => {
    for (const text of ['flex gap-3', 'README', '--force', '/etc/passwd', '../up.ts', 'a/../../b.ts'])
      fileLinks.resolve(SESSION, text);
    await settle();
    expect(probe.calls).toEqual([]);
  });

  it('bounds probes to 20 in flight and 200 per session', async () => {
    probe.hold = true;
    for (let index = 0; index < 250; index += 1) fileLinks.resolve(SESSION, `src/f${index}.ts`);
    expect(probe.calls).toHaveLength(20);
    while (probe.pending.length > 0) {
      for (const release of probe.pending.splice(0)) release();
      await settle();
    }
    expect(probe.calls).toHaveLength(200);
  });

  it('turns a reveal into the range of that line or column', () => {
    const text = 'one\ntwo\nthree';
    expect(revealRange(text, { line: 2 })).toEqual({ from: 4, to: 7 });
    expect(revealRange(text, { line: 3, column: 2 })).toEqual({ from: 9, to: 9 });
    expect(revealRange(text, { line: 99 })).toEqual({ from: 8, to: 13 });
  });

  it('refuses anything the session did not change', () => {
    expect(fileLinks.resolve(SESSION, 'src/other.ts')).toBeUndefined();
    expect(fileLinks.resolve(SESSION, 'flex gap-3')).toBeUndefined();
    expect(fileLinks.resolve(SESSION, '')).toBeUndefined();
  });

  it('refuses a session that changed nothing, and the unfocused page', () => {
    expect(fileLinks.resolve('s2', 'src/app.ts')).toBeUndefined();
    expect(fileLinks.resolve(null, 'src/app.ts')).toBeUndefined();
  });

  it('opens a changed file on its history when the caller is sure it is a path', () => {
    const tab = fileLinks.openPath?.(SESSION, 'src/app.ts');
    expect(tab?.id).toBe(fileLinks.resolve(SESSION, 'src/app.ts')?.id);
  });

  it('opens recorded outside paths on history rather than the cwd-bounded preview', () => {
    filesChannel.apply(
      SESSION,
      filesChannel.parse({ items: [{ ...item('../../tmp/note.md'), path: '/tmp/note.md' }] })!,
    );
    for (const filePath of ['/tmp/note.md', '../../tmp/note.md']) {
      const tab = fileLinks.openPath?.(SESSION, filePath);
      expect(tab?.id).toBe(fileLinks.resolve(SESSION, filePath)?.id);
      expect(tab?.label).toBe('note.md');
      expect(tab?.id.endsWith('-preview')).toBe(false);
    }
  });

  it('opens a file the session never changed read-only, which resolve refuses', () => {
    expect(fileLinks.resolve(SESSION, 'src/other.ts')).toBeUndefined();
    const tab = fileLinks.openPath?.(SESSION, '/repo/src/other.ts');
    expect(tab?.label).toBe('other.ts');
    expect(tab?.id.endsWith('-preview')).toBe(true);
  });

  it('leaves session artifact references to the artifact viewer', () => {
    for (const prefix of ['artifact:', 'temporary:', 'space:', '@artifact:', '@space:']) {
      const path = `${prefix}board.canvas.json`;
      filesChannel.apply(SESSION, { items: [item(path)] });
      expect(fileLinks.openPath?.(SESSION, path)).toBeUndefined();
      expect(fileLinks.resolve(SESSION, path)).toBeUndefined();
    }
  });

  it('uses Author for workspace canvas links and falls back to file tabs without a canvas fill', () => {
    const path = 'docs/map.canvas.json';
    filesChannel.apply(SESSION, { items: [item(path)] });
    const board = { id: 'author-board', label: 'Map', panel: () => null };
    const lookup =
      (installed: boolean): WebPluginSlotProps['slotData'] =>
      <Data>(slot: SlotDeclaration<Data>) => {
        if (slot.slot !== 'author.open-source') return [];
        const data = {
          createCanvasTab: (input: { path: string }) => (installed && input.path === path ? board : undefined),
        };
        return [{ pluginId: 'author', id: 'open-source', order: 0, data: data as Data }];
      };
    const linkMethods: NonNullable<FileLinkSource['openPath']>[] = [fileLinks.resolve, fileLinks.openPath!];
    for (const link of linkMethods) {
      expect(link(SESSION, `/repo/${path}`, lookup(true))).toBe(board);
      expect(link(SESSION, path, lookup(false))?.id).toBe(fileLinks.resolve(SESSION, path)?.id);
    }
    filesChannel.apply(SESSION, { items: [] });
    expect(fileLinks.openPath?.(SESSION, path, lookup(true))).toBe(board);
    expect(fileLinks.openPath?.(SESSION, path, lookup(false))?.id.endsWith('-preview')).toBe(true);
    expect(fileLinks.resolve(SESSION, path, lookup(true))).toBeUndefined();
  });

  it('hands a :line reveal to the Author canvas it builds, so the panel opens at that line', () => {
    const path = 'docs/map.canvas.json';
    filesChannel.apply(SESSION, { items: [item(path)] });
    const seen: unknown[] = [];
    const lookup: WebPluginSlotProps['slotData'] = <Data>(slot: SlotDeclaration<Data>) => {
      if (slot.slot !== 'author.open-source') return [];
      const data = {
        createCanvasTab: (input: { path: string; reveal?: unknown }) => {
          seen.push(input.reveal);
          return { id: 'author-board', label: 'Map', panel: () => null };
        },
      };
      return [{ pluginId: 'author', id: 'open-source', order: 0, data: data as Data }];
    };
    expect(fileLinks.resolve(SESSION, `${path}:12:3`, lookup)?.reveal).toEqual({ line: 12, column: 3 });
    expect(seen).toEqual([{ line: 12, column: 3 }]);
    filesChannel.apply(SESSION, { items: [] });
  });

  it('has nothing to open for a call with no path', () => {
    expect(fileLinks.openPath?.(SESSION, '')).toBeUndefined();
    expect(fileLinks.openPath?.(SESSION, '   ')).toBeUndefined();
  });

  it('fingerprints the paths, so a swap at equal length still re-resolves', () => {
    const before = fileLinks.fingerprint(SESSION);
    filesChannel.apply(SESSION, filesChannel.parse({ items: [item('src/app.ts'), item('docs/CHANGES.md')] })!);
    expect(fileLinks.fingerprint(SESSION)).not.toBe(before);
  });

  it('notifies while the file list changes and stops on unsubscribe', () => {
    let seen = 0;
    const unsubscribe = fileLinks.subscribe(() => {
      seen += 1;
    });
    filesChannel.apply(SESSION, filesChannel.parse({ items: [item('src/app.ts')] })!);
    expect(seen).toBeGreaterThan(0);
    unsubscribe();
    const settled = seen;
    filesChannel.apply(SESSION, filesChannel.parse({ items: [] })!);
    expect(seen).toBe(settled);
  });
});
