// @vitest-environment jsdom
import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  file: vi.fn(),
  detail: vi.fn(),
  markdown: vi.fn(),
  failures: vi.fn(),
  sources: ['image.png'],
  loaders: [] as ((source: string) => Promise<{ dispose(): void }>)[],
}));
vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return { Text: Host, View: Host, ScrollView: Host };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../../generated/client.native', () => ({ api: { session: () => ({ file: calls.file }) } }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/filesApi.native', () => ({
  fetchFileDetail: calls.detail,
  deleteFile: vi.fn(),
  prepareFileSave: vi.fn(),
  saveFileContent: vi.fn(),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Button: Host,
    CodeBlock: Host,
    DropdownMenu: Host,
    DropdownMenuContent: Host,
    DropdownMenuItem: Host,
    DropdownMenuTrigger: Host,
    KebabIcon: Host,
    Label: Host,
    SegmentedControl: Host,
    Sheet: Host,
    SheetBody: Host,
    SheetContent: Host,
    SheetHeader: Host,
    SheetTitle: Host,
    Textarea: Host,
    fontOf: () => '',
    Markdown: ({ loadImage }: { loadImage: (source: string) => Promise<{ dispose(): void }> }) => {
      calls.markdown();
      calls.loaders.push(loadImage);
      useEffect(() => {
        let active = true;
        const assets: { dispose(): void }[] = [];
        for (const source of calls.sources) {
          void loadImage(source)
            .then((loaded) => {
              if (active) assets.push(loaded);
              else loaded.dispose();
            })
            .catch(calls.failures);
        }
        return () => {
          active = false;
          for (const asset of assets) asset.dispose();
        };
      }, [loadImage]);
      return null;
    },
  };
});

import { FilePanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FilePanel.native';
import { FilePreview } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FilePreview.native';
import {
  addComment,
  files,
  filesChannel,
  storeDetail,
  storeError,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/filesStore.native';
import type { FileEditsDetailView } from '../../src/types/fileEditsApi';

let root: Root;
const detail: FileEditsDetailView = {
  path: '/repo/docs/readme.md',
  relPath: 'docs/readme.md',
  working: { content: '![image](image.png)', hash: 'first', unavailable: false },
  versions: [],
  cumulative: { additions: 0, removals: 0 },
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  files.reset();
  vi.clearAllMocks();
  calls.sources = ['image.png'];
  calls.loaders = [];
  calls.file.mockImplementation(async () => ({
    ok: true,
    response: new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
  }));
  calls.detail.mockResolvedValue({ ok: true, detail });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it('keeps Markdown images loaded across parent rerenders, but reloads for document identity changes', async () => {
  const props = slotPropsFixture({ sessionId: 'one' }).props;
  const render = async (path = 'docs/readme.md', sessionId: string | null = 'one', hash = 'first') => {
    await act(async () => {
      root.render(createElement(FilePreview, { ...props, sessionId, path, working: { ...detail.working, hash } }));
    });
  };
  await render();
  await render();
  expect(calls.file).toHaveBeenCalledTimes(1);
  expect(calls.file.mock.calls[0]![0]).toMatchObject({ query: { path: 'docs/image.png' } });
  await render('other/readme.md');
  await render('other/readme.md', 'two');
  await render('other/readme.md', 'two', 'changed');
  expect(calls.file).toHaveBeenCalledTimes(4);
});

it('reloads only changed referenced images without changing the Markdown document', async () => {
  calls.sources = ['image.png', 'other.png'];
  const props = slotPropsFixture({ sessionId: 'one' }).props;
  const image = (name: string, count = 1) => ({
    path: `/repo/docs/${name}`,
    relPath: `docs/${name}`,
    tool: 'write' as const,
    count,
    at: count,
    diffable: false,
  });
  storeDetail('one', detail);
  filesChannel.apply('one', { items: [image('image.png'), image('other.png')] });
  await act(async () => {
    root.render(createElement(FilePanel, { ...props, filePath: detail.path, relPath: detail.relPath }));
  });
  expect(calls.file).toHaveBeenCalledTimes(2);
  const renders = calls.markdown.mock.calls.length;
  await act(async () => {
    filesChannel.apply('one', { items: [image('image.png'), image('other.png'), image('unrelated.png')] });
  });
  expect(calls.markdown).toHaveBeenCalledTimes(renders);
  expect(calls.file).toHaveBeenCalledTimes(2);
  await act(async () => {
    filesChannel.apply('one', { items: [image('image.png', 2), image('other.png'), image('unrelated.png')] });
  });
  expect(calls.file).toHaveBeenCalledTimes(3);
  expect(calls.file.mock.calls[2]![0]).toMatchObject({ query: { path: 'docs/image.png' } });
  await act(async () => {
    filesChannel.apply('one', { items: [image('image.png', 2), image('other.png')] });
  });
  expect(calls.file).toHaveBeenCalledTimes(3);
});

it('evicts failed image requests so the same loader can retry', async () => {
  const props = slotPropsFixture({ sessionId: 'one' }).props;
  calls.file.mockRejectedValueOnce(new Error('temporary failure'));
  await act(async () => {
    root.render(createElement(FilePreview, { ...props, path: detail.relPath, working: detail.working }));
  });
  expect(calls.failures).toHaveBeenCalledOnce();
  await act(async () => {
    await calls.loaders.at(-1)!('image.png');
  });
  expect(calls.file).toHaveBeenCalledTimes(2);
});

it('unsubscribes image revisions and ignores late image completion after unmount', async () => {
  const props = slotPropsFixture({ sessionId: 'one' }).props;
  let complete!: (result: { ok: true; response: Response }) => void;
  calls.file.mockReturnValue(new Promise<{ ok: true; response: Response }>((resolve) => (complete = resolve)));
  await act(async () => {
    root.render(createElement(FilePreview, { ...props, path: detail.relPath, working: detail.working }));
  });
  const renders = calls.markdown.mock.calls.length;
  await act(async () => root.unmount());
  await act(async () => {
    filesChannel.apply('one', {
      items: [
        { path: '/repo/docs/image.png', relPath: 'docs/image.png', tool: 'write', count: 2, at: 2, diffable: false },
      ],
    });
    complete({ ok: true, response: new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } }) });
  });
  expect(calls.file).toHaveBeenCalledOnce();
  expect(calls.markdown).toHaveBeenCalledTimes(renders);
  expect(calls.failures).not.toHaveBeenCalled();
});

it('ignores unrelated files and comments while keeping current-file changes reactive', async () => {
  storeDetail('one', detail);
  const props = slotPropsFixture({ sessionId: 'one' }).props;
  await act(async () => {
    root.render(createElement(FilePanel, { ...props, filePath: detail.path, relPath: detail.relPath }));
  });
  const renders = calls.markdown.mock.calls.length;
  await act(async () => {
    storeDetail('one', { ...detail, path: '/repo/other.md' });
    storeError('one', '/repo/other.md', 'not readable');
    addComment('one', { id: 'other', path: '/repo/other.md', relPath: 'other.md', snippet: '', body: 'note' });
    filesChannel.apply('one', { items: [] });
  });
  expect(calls.markdown).toHaveBeenCalledTimes(renders);
  expect(calls.file).toHaveBeenCalledTimes(1);
  await act(async () => {
    addComment('one', { id: 'here', path: detail.path, relPath: detail.relPath, snippet: '', body: 'note' });
  });
  expect(calls.markdown.mock.calls.length).toBeGreaterThan(renders);
  expect(calls.file).toHaveBeenCalledTimes(1);
  await act(async () => {
    storeDetail('one', { ...detail, working: { ...detail.working, hash: 'new', content: 'new image document' } });
  });
  expect(calls.file).toHaveBeenCalledTimes(2);
});

// Native compositions get this capability from the shell; DOM tests bind their own byte implementation.
bindNativeByteCodec({
  encode: (bytes) => btoa(String.fromCharCode(...bytes)),
  decode: (text) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0)),
});
