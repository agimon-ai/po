/// <reference types="node" />
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createContext, createElement, useContext, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpaceSummary, SpaceTrashEntry } from '../../src/types/space';

const api = vi.hoisted(() => {
  const files = { items: ['a.md', 'b.md'].map((path) => ({ path, name: path, size: 1, modifiedAt: 1 })) };
  return {
    files,
    spaces: [] as Pick<SpaceSummary, 'id' | 'label' | 'capabilities'>[],
    preview: vi.fn(async (_space: string, path: string) => ({
      path,
      content: 'Secret words',
      mimeType: 'text/markdown',
    })),
    media: vi.fn(),
    save: vi.fn(),
    createSpace: vi.fn(),
    deleteSpace: vi.fn(),
    purge: vi.fn(),
    lists: 0,
    list: (): Promise<unknown> => Promise.resolve(files),
    computer: (_hostId: string): Promise<unknown> => Promise.resolve(files),
    trash: [] as SpaceTrashEntry[],
    loadTrash: vi.fn(),
    deleteEntry: vi.fn(),
    restoreEntry: vi.fn(),
    readSpaceText: vi.fn(),
    writeSpaceFile: vi.fn(),
    renameSpaceEntry: vi.fn(),
    fetchSpaceTemplates: vi.fn(),
    requestSpaceTemplate: vi.fn(),
  };
});
vi.mock('../../src/extensions/(frontend)/_lib/spaceApi.native', () => ({
  fetchSpaces: () => Promise.resolve(api.spaces),
  fetchSpaceFiles: () => {
    api.lists += 1;
    return api.list();
  },
  fetchComputerFiles: (hostId: string) => api.computer(hostId),
  fetchSpacePreview: api.preview,
  fetchSpaceMedia: api.media,
  prepareSpaceSave: api.save,
  createCustomSpace: api.createSpace,
  deleteCustomSpace: api.deleteSpace,
  purgeSpaceTrash: api.purge,
  fetchSpaceTrash: api.loadTrash,
  deleteSpaceEntry: api.deleteEntry,
  restoreSpaceTrash: api.restoreEntry,
  readSpaceText: api.readSpaceText,
  writeSpaceFile: api.writeSpaceFile,
  renameSpaceEntry: api.renameSpaceEntry,
  fetchSpaceTemplates: api.fetchSpaceTemplates,
  requestSpaceTemplate: api.requestSpaceTemplate,
}));
vi.mock('@agimon-ai/po-core/native', () => {
  // Production useT keeps the translator stable until the locale store changes.
  const translate = (_key: string, fallback: string, values: Record<string, unknown> = {}) =>
    fallback.replace(/\{(\w+)\}/gu, (_match, name: string) => String(values[name]));
  return { useT: () => translate };
});
const box = vi.hoisted(
  () =>
    ({ children }: { children?: ReactNode }) =>
      children,
);
vi.mock('react-native', () => ({ ScrollView: box, Text: box, View: box }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => {
  const menu = createContext({ open: false, toggle: () => {}, close: () => {} });
  const radio = createContext<(value: string) => void>(() => {});
  function Menu({ children }: { children?: ReactNode }) {
    const [open, setOpen] = useState(false);
    return createElement(
      menu.Provider,
      { value: { open, toggle: () => setOpen(!open), close: () => setOpen(false) } },
      children,
    );
  }
  function MenuTrigger({
    children,
    accessibilityLabel,
    disabled,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) {
    const { toggle } = useContext(menu);
    return createElement('button', { onClick: toggle, 'aria-label': accessibilityLabel, disabled }, children);
  }
  function MenuContent({ children }: { children?: ReactNode }) {
    return useContext(menu).open ? createElement('div', { role: 'menu' }, children) : null;
  }
  function MenuItem({
    children,
    onSelect,
    disabled,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) {
    const { close } = useContext(menu);
    return createElement(
      'button',
      {
        role: 'menuitem',
        disabled,
        onClick: () => {
          close();
          onSelect?.();
        },
      },
      children,
    );
  }
  function RadioGroup({ children, onValueChange }: { children?: ReactNode; onValueChange: (value: string) => void }) {
    return createElement(radio.Provider, { value: onValueChange }, children);
  }
  function RadioItem({ children, value }: { children?: ReactNode; value: string }) {
    const change = useContext(radio);
    return createElement(MenuItem, { onSelect: () => change(value) }, children);
  }
  return {
    Badge: box,
    Panel: box,
    StatusBadge: box,
    CopyButton: ({ text }: { text: string }) =>
      createElement('button', { 'aria-label': 'Copy', onClick: () => undefined, 'data-copy-text': text }, 'Copy'),
    LoadingState: ({ label }: { label?: string }) => createElement('div', null, label ?? 'Loading...'),
    ChevronDownIcon: () => createElement('span', null, 'v'),
    ChevronRightIcon: () => createElement('span', null, '>'),
    DropdownMenu: Menu,
    DropdownMenuTrigger: MenuTrigger,
    DropdownMenuContent: MenuContent,
    DropdownMenuSeparator: () => null,
    DropdownMenuItem: MenuItem,
    DropdownMenuRadioGroup: RadioGroup,
    DropdownMenuRadioItem: RadioItem,
    Select: ({
      title,
      value,
      onValueChange,
      options,
    }: {
      title?: string;
      value: string;
      onValueChange: (v: string) => void;
      options: readonly { value: string; label: string }[];
    }) =>
      createElement(
        'select',
        { 'aria-label': title, value, onChange: (e: { target: { value: string } }) => onValueChange(e.target.value) },
        options.map((opt) => createElement('option', { key: opt.value, value: opt.value }, opt.label)),
      ),
    FileIcon: () => null,
    fontOf: () => '',
    Button: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
    }) => createElement('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
    EmptyState: ({
      title,
      description,
      action,
      secondaryAction,
    }: {
      title: string;
      description?: string;
      action?: { label: string; onAction: () => void };
      secondaryAction?: { label: string; onAction: () => void };
    }) =>
      createElement(
        'div',
        null,
        title,
        description,
        action ? createElement('button', { onClick: action.onAction }, action.label) : null,
        secondaryAction ? createElement('button', { onClick: secondaryAction.onAction }, secondaryAction.label) : null,
      ),
    Input: ({
      value,
      onChangeText,
      placeholder,
      accessibilityLabel,
      disabled = false,
    }: {
      value: string;
      onChangeText: (v: string) => void;
      placeholder?: string;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) =>
      createElement('input', {
        value,
        placeholder,
        'aria-label': accessibilityLabel,
        disabled,
        onChange: (e: { target: { value: string } }) => onChangeText(e.target.value),
        onInput: (e: { target: { value: string } }) => onChangeText(e.target.value),
      }),
    Textarea: ({
      value,
      onChangeText,
      placeholder,
      accessibilityLabel,
    }: {
      value: string;
      onChangeText: (v: string) => void;
      placeholder?: string;
      accessibilityLabel?: string;
    }) =>
      createElement('textarea', {
        value,
        placeholder,
        'aria-label': accessibilityLabel,
        onChange: (e: { target: { value: string } }) => onChangeText(e.target.value),
        onInput: (e: { target: { value: string } }) => onChangeText(e.target.value),
      }),
    Markdown: ({ text }: { text: string }) => createElement('div', { 'data-testid': 'native-markdown' }, text),
    SegmentedControl: ({
      options,
      onValueChange,
    }: {
      options: readonly { value: string; label: string }[];
      onValueChange: (v: string) => void;
    }) =>
      createElement(
        'div',
        null,
        options.map((opt) =>
          createElement('button', { key: opt.value, onClick: () => onValueChange(opt.value) }, opt.label),
        ),
      ),
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog' }, children) : null,
    SheetContent: ({
      children,
      footer,
      onCloseAttempt,
    }: {
      children?: ReactNode;
      footer?: ReactNode;
      onCloseAttempt?: () => void;
    }) =>
      createElement(
        'div',
        null,
        onCloseAttempt ? createElement('button', { onClick: onCloseAttempt, 'aria-label': 'Close' }, 'Close') : null,
        children,
        footer,
      ),
    SheetHeader: box,
    SheetTitle: box,
    SheetBody: box,
    SheetFooter: box,
    ListRow: ({
      title,
      description,
      trailing,
      onPress,
    }: {
      title: string;
      description?: string;
      trailing?: ReactNode;
      onPress?: () => void;
    }) =>
      onPress
        ? createElement('div', null, createElement('button', { onClick: onPress }, title, description), trailing)
        : createElement('div', null, title, description, trailing),
    FileList: ({
      items,
      error,
      onRetry,
      onOpen,
    }: {
      items: { path: string }[];
      error?: string;
      onRetry?: () => void;
      onOpen: (path: string) => void;
    }) =>
      createElement(
        'div',
        null,
        error,
        error && onRetry ? createElement('button', { onClick: onRetry }, 'Try again') : null,
        items.map((item) => createElement('button', { key: item.path, onClick: () => onOpen(item.path) }, item.path)),
      ),
    FileViewer: function FileViewer({
      loadPreview,
      loadMedia,
      prepareSave,
      onOpenPath,
    }: {
      loadPreview: (signal: AbortSignal) => Promise<{ content: string }>;
      loadMedia: (signal: AbortSignal) => Promise<unknown>;
      prepareSave: (signal: AbortSignal) => Promise<unknown>;
      onOpenPath: (path: string) => void;
    }) {
      const [content, setContent] = useState('');
      useEffect(() => {
        void loadPreview(new AbortController().signal).then((preview) => setContent(preview.content));
      }, [loadPreview]);
      return (
        <div>
          <p>{content}</p>
          <button onClick={() => onOpenPath('linked.md')}>Follow link</button>
          <button onClick={() => void loadMedia(new AbortController().signal)}>Load media</button>
          <button onClick={() => void prepareSave(new AbortController().signal)}>Save file</button>
        </div>
      );
    },
  };
});

import { SpaceApiError, SpaceDenied } from '../../src/dataTypes/spaceApiErrors';
import {
  SpaceFileTab,
  SpaceHomeCard,
  SpaceHostPage,
  SpaceHostEditSheet,
} from '../../src/extensions/(frontend)/_components/SpaceHost.native';
import { spacePageDraftStore } from '../../src/extensions/(frontend)/_lib/spacePageDraft';
import { sha256HexSync } from '../../src/extensions/(frontend)/_lib/spaceSha256';

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
let root: Root;
let close: () => void;

const text = () => document.body.textContent ?? '';
const buttons = (label: string) =>
  [...document.querySelectorAll('button')].filter((entry) => entry.textContent?.startsWith(label));
const press = async (label: string, within: ParentNode = document) => {
  const button = [...within.querySelectorAll('button')].find((entry) => entry.textContent?.startsWith(label));
  expect(button, `${label}: ${text()}`).toBeDefined();
  await act(async () => button!.click());
};

const choose = async (trigger: string, action: string) => {
  await press(trigger);
  const menu = document.querySelector('[role="menu"]');
  expect(menu).not.toBeNull();
  await press(action, menu!);
};

const deleteFile = async () => {
  await choose('More', 'Delete');
  expect(api.deleteEntry).not.toHaveBeenCalled();
  await press('Delete', document.querySelector('[role="dialog"]')!);
};

beforeEach(() => {
  const dom = new JSDOM('<div id="root"></div>');
  close = () => dom.window.close();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Event',
    'Node',
    'MutationObserver',
    'getComputedStyle',
  ] as const)
    vi.stubGlobal(name, dom.window[name]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.getElementById('root')!);
  api.spaces = [{ id: 'personal', label: 'Personal' }];
  api.preview.mockClear();
  api.media.mockReset();
  api.save.mockReset();
  api.createSpace.mockReset();
  api.deleteSpace.mockReset();
  api.purge.mockReset();
  api.lists = 0;
  api.list = () => Promise.resolve(api.files);
  api.computer = () => Promise.resolve(api.files);
  api.trash = [];
  api.loadTrash.mockReset().mockImplementation(async () => api.trash);
  api.deleteEntry.mockReset();
  api.restoreEntry.mockReset();
  api.readSpaceText.mockReset().mockImplementation(async (_space: string, _path: string) => {
    const content = 'Secret words';
    return {
      text: content,
      baseSha256: sha256HexSync(new TextEncoder().encode(content)),
      byteLength: content.length,
    };
  });
  api.writeSpaceFile.mockReset();
  api.renameSpaceEntry.mockReset();
  api.fetchSpaceTemplates.mockReset();
  api.requestSpaceTemplate.mockReset();
  spacePageDraftStore.setState(() => ({ entries: {} }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SpaceHostPage', () => {
  it('deletes the open file and restores it from Recently deleted', async () => {
    const entry: SpaceTrashEntry = {
      entryId: 'trash-a',
      kind: 'file',
      spaceId: 'personal',
      spaceLabel: 'Personal',
      originalPath: 'a.md',
      name: 'a.md',
      deletedAt: 1,
      itemCount: 1,
      size: 1,
    };
    api.deleteEntry.mockImplementation(async () => {
      api.trash = [entry];
      api.list = () => Promise.resolve({ items: api.files.items.slice(1) });
      return entry;
    });
    api.restoreEntry.mockImplementation(async () => {
      api.trash = [];
      api.list = () => Promise.resolve(api.files);
      return { restoredKind: 'file', spaceId: 'personal', path: 'a.md' };
    });

    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await press('Files');
    await press('a.md');
    await deleteFile();
    expect(api.deleteEntry).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'a.md',
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    expect(text()).not.toContain('Secret words');
    expect(buttons('a.md')).toHaveLength(0);
    await choose('More', 'Recently deleted (1)');
    expect(text()).toContain('a.md');
    await press('Restore');
    expect(api.restoreEntry).toHaveBeenCalledExactlyOnceWith('trash-a', undefined, expect.any(AbortSignal), undefined);
    expect(text()).toContain('Recently deleted is empty');
    await press('Close');
    await press('a.md');
    expect(text()).toContain('Secret words');
  });

  it('unmounts the open file on a refusal, stops polling, and reopens it after one Try again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await press('Files');
    await press('a.md');
    expect(text()).toContain('Secret words');
    expect(text()).toContain('Back to Personal');
    api.list = () => Promise.reject(new SpaceDenied({ message: 'Files could not be loaded.' }));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(text()).toContain("You don't have access to this space");
    expect(text()).not.toContain('Secret words');
    expect(text()).not.toContain('b.md');
    const asked = api.lists;
    await act(async () => vi.advanceTimersByTime(9000));
    expect(api.lists).toBe(asked);
    api.list = () => Promise.resolve(api.files);
    await press('Try again');
    expect(api.lists).toBe(asked + 1);
    expect(text()).toContain('Secret words');
  });

  it('clears stale trash but keeps files available when only the trash refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failure = new Error('Trash unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.trash = [
      {
        entryId: 'old-entry',
        kind: 'file',
        spaceId: 'personal',
        spaceLabel: 'Personal',
        originalPath: 'old.md',
        name: 'old.md',
        deletedAt: 1,
        itemCount: 1,
        size: 1,
      },
    ];
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await choose('More', 'Recently deleted (1)');
    expect(text()).toContain('old.md');
    api.loadTrash.mockRejectedValue(failure);
    await act(async () => vi.advanceTimersByTime(3000));
    expect(warn).toHaveBeenCalledWith('[po-space] Trash refresh failed:', failure);
    expect(text()).not.toContain('old.md');
    expect(text()).toContain('Recently deleted is empty');
    await press('Close');
    await press('Files');
    await press('a.md');
    expect(text()).toContain('Secret words');
  });

  it('does not log a trash refusal or treat it as a refusal to list files', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.loadTrash.mockRejectedValue(new SpaceDenied({ message: 'Trash could not be loaded.' }));
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await choose('More', 'Recently deleted');
    expect(text()).toContain('Recently deleted is empty');
    expect(warn).not.toHaveBeenCalled();
    await press('Close');
    expect(text()).not.toContain("You don't have access to this space");
    expect(buttons('a')).toHaveLength(1);
  });

  it('drops a late trash result after the inventory denies access', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishTrash!: (entries: SpaceTrashEntry[]) => void;
    api.loadTrash.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishTrash = resolve;
        }),
    );
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await choose('More', 'Recently deleted');
    api.list = () => Promise.reject(new SpaceDenied({ message: 'Files could not be loaded.' }));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(text()).toContain("You don't have access to this space");
    await act(async () =>
      finishTrash([
        {
          entryId: 'late',
          kind: 'file',
          spaceId: 'personal',
          spaceLabel: 'Personal',
          name: 'secret.md',
          originalPath: 'secret.md',
          deletedAt: 1,
          itemCount: 1,
          size: 1,
        },
      ]),
    );
    await choose('More', 'Recently deleted');
    expect(text()).not.toContain('secret.md');
    expect(text()).toContain("You don't have access to this space");
  });

  it('keeps the listed files beside a failure that is not a refusal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    api.list = () => Promise.reject(new Error('Disk busy'));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(text()).toContain('Disk busy');
    expect(text()).toContain('b');
  });
});

describe('SpaceHomeCard', () => {
  it('keys rows by computer and opens only the current computer, whatever the order', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const openPage = vi.fn();
    const mac = (hostId: string) => ({ hostId, label: 'MacBook Pro' });
    api.computer = () => Promise.resolve({ items: [api.files.items[0]] });
    const render = (connectedHosts: { hostId: string; label: string }[]) =>
      act(async () =>
        root.render(
          <SpaceHomeCard {...slotPropsFixture().props} openPage={openPage} host={{ hostId: 'here', connectedHosts }} />,
        ),
      );
    await render([mac('here'), mac('there')]);
    expect(buttons('a.md')).toHaveLength(2);
    await render([mac('there'), mac('here')]);
    expect(buttons('a.md')).toHaveLength(2);
    await press('a.md');
    expect(openPage).toHaveBeenCalledWith('there/space', 'space:personal/a.md');
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/u);
  });

  it('counts one file in the singular and names a refusal without its error', async () => {
    api.computer = (hostId) =>
      hostId === 'here'
        ? Promise.resolve({ items: [api.files.items[0]] })
        : Promise.reject(new SpaceDenied({ message: 'x' }));
    await act(async () =>
      root.render(
        <SpaceHomeCard
          {...slotPropsFixture().props}
          host={{
            hostId: 'here',
            connectedHosts: [
              { hostId: 'here', label: 'Mac' },
              { hostId: 'there', label: 'Studio' },
            ],
          }}
        />,
      ),
    );
    expect(text()).toContain('1 file');
    expect(text()).not.toContain('1 files');
    expect(text()).toContain("Studio: you don't have access");
  });

  it('reads this computer alone without paired computers, and opens Space from the header', async () => {
    const openPage = vi.fn();
    api.list = () => Promise.resolve({ items: [] });
    await act(async () => root.render(<SpaceHomeCard {...slotPropsFixture().props} openPage={openPage} />));
    expect(text()).toContain('No files yet');
    expect(text()).toContain('0 files');
    await press('Space');
    expect(openPage).toHaveBeenCalledWith('space', undefined);
  });

  it('names a single computer failure and refusal plainly', async () => {
    api.list = () => Promise.reject(new Error('Disk busy'));
    await act(async () => root.render(<SpaceHomeCard {...slotPropsFixture().props} />));
    expect(text()).toContain("Couldn't load files");
    await act(async () => root.unmount());
    root = createRoot(document.getElementById('root')!);
    api.list = () => Promise.reject(new SpaceDenied({ message: 'x' }));
    await act(async () => root.render(<SpaceHomeCard {...slotPropsFixture().props} />));
    expect(text()).toContain("You don't have access");
  });

  it('can refresh a reachable computer from the offline retry control', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('Storage offline')).mockResolvedValue(api.files);
    api.computer = list;
    await act(async () =>
      root.render(
        <SpaceHomeCard
          {...slotPropsFixture().props}
          host={{
            hostId: 'here',
            connectedHosts: [
              { hostId: 'here', label: 'Mac' },
              { hostId: 'there', label: 'Studio', connected: false },
            ],
          }}
        />,
      ),
    );
    expect(text()).toContain("Mac: couldn't load files");
    await press('Retry');
    expect(list.mock.calls).toEqual([['here'], ['here']]);
    expect(text()).not.toContain("Mac: couldn't load files");
    expect(buttons('a.md')).toHaveLength(1);
  });

  it('names failing and offline computers when there are several', async () => {
    api.computer = () => Promise.reject(new Error('Disk busy'));
    await act(async () =>
      root.render(
        <SpaceHomeCard
          {...slotPropsFixture().props}
          host={{
            hostId: 'here',
            connectedHosts: [
              { hostId: 'here', label: 'Mac' },
              { hostId: 'there', label: 'Studio', connected: false } as { hostId: string; label: string },
            ],
          }}
        />,
      ),
    );
    expect(text()).toContain("Mac: couldn't load files");
    expect(text()).toContain('Studio is offline');
  });
});

const origin = () => ({ hostId: 'studio', hostLabel: 'Studio', request: vi.fn() });

describe('native Space pickers and previews', () => {
  it('switches computers and spaces, then creates, deletes and undoes a custom space', async () => {
    const spaceTransport = origin();
    const switchHostPage = vi.fn();
    const shared = { id: 'shared', label: 'Shared' };
    const personal = { id: 'personal', label: 'Personal' };
    const custom = {
      id: 'custom',
      label: 'Space 3',
      capabilities: {
        deleteSpace: true,
        renameSpace: true,
        writeFiles: true,
        deleteFiles: true,
        moveIn: true,
        moveOut: true,
      },
    };
    const entry: SpaceTrashEntry = {
      entryId: 'deleted-custom',
      kind: 'space',
      name: custom.label,
      spaceId: custom.id,
      spaceLabel: custom.label,
      originalPath: '',
      deletedAt: 1,
      itemCount: 2,
      size: 2,
    };
    api.spaces = [personal, shared];
    api.list = () => Promise.resolve({ ...api.files, inventoryDigest: 'version' });
    api.createSpace.mockImplementation(async () => {
      api.spaces = [personal, shared, custom];
      return custom;
    });
    api.deleteSpace.mockImplementation(async () => {
      api.spaces = [personal, shared];
      return entry;
    });
    api.restoreEntry.mockImplementation(async () => {
      api.spaces = [personal, shared, custom];
      return { restoredKind: 'space', spaceId: custom.id };
    });

    await act(async () =>
      root.render(
        <SpaceHostPage
          {...slotPropsFixture().props}
          spaceTransport={spaceTransport}
          pageHosts={[
            { id: 'studio', label: 'Studio' },
            { id: 'laptop', label: 'Laptop' },
          ]}
          switchHostPage={switchHostPage}
        />,
      ),
    );
    expect(text()).toContain('Studio');
    await choose('Studio', 'Laptop');
    expect(switchHostPage).toHaveBeenCalledExactlyOnceWith('laptop');
    await choose('Personal', 'Shared');
    await press('Files');
    await press('a.md');
    expect(text()).toContain('Back to Shared');
    await press('Back to Shared');
    await choose('Shared', '+ New space');
    const name = document.querySelector<HTMLInputElement>('[role=dialog] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(name, custom.label);
      name.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await press('Create space', document.querySelector('[role=dialog]')!);
    expect(api.createSpace).toHaveBeenCalledExactlyOnceWith(custom.label, expect.any(AbortSignal), spaceTransport);
    await choose(custom.label, 'Delete space');
    await press('Delete space', document.querySelector('[role=dialog]')!);
    expect(api.deleteSpace).toHaveBeenCalledExactlyOnceWith(
      custom.id,
      'version',
      expect.any(AbortSignal),
      spaceTransport,
    );
    expect(text()).toContain('Deleted "Space 3" (2 files)');
    await press('Undo');
    expect(api.restoreEntry).toHaveBeenCalledExactlyOnceWith(
      entry.entryId,
      undefined,
      expect.any(AbortSignal),
      spaceTransport,
    );
    expect(text()).not.toContain('Deleted "Space 3"');
    await press('Files');
    await press('a.md');
    expect(text()).toContain('Back to Space 3');
  });

  it('opens non-Markdown files via FileViewer with loadMedia/prepareSave and no native Work in session CTA', async () => {
    const spaceTransport = origin();
    const { props } = slotPropsFixture();
    await act(async () =>
      root.render(<SpaceHostPage {...props} spaceTransport={spaceTransport} pageItemId="space:personal/diagram.pdf" />),
    );
    await press('Load media');
    await press('Save file');
    for (const request of [api.media, api.save]) {
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'personal',
        'diagram.pdf',
        expect.any(AbortSignal),
        spaceTransport,
      );
    }
    expect(buttons('Open in session')).toHaveLength(0);
    expect(buttons('Work in session')).toHaveLength(0);
  });

  it.each([
    { outcome: { outcome: 'editor' }, notice: undefined },
    { outcome: { outcome: 'preview-only', reason: 'Read only' }, notice: 'Read only' },
    { outcome: { outcome: 'failed' }, notice: 'Opened as preview only.' },
  ])('keeps linked transcript files scoped to the session ($outcome.outcome)', async ({ outcome, notice }) => {
    const spaceTransport = origin();
    const openSpaceItemInSession = vi.fn().mockResolvedValue(outcome);
    await act(async () =>
      root.render(
        <SpaceFileTab
          {...slotPropsFixture({ sessionId: 'source' }).props}
          space="shared"
          path="a.md"
          spaceTransport={spaceTransport}
          openSpaceItemInSession={openSpaceItemInSession}
        />,
      ),
    );
    await press('Follow link');
    expect(api.preview).toHaveBeenLastCalledWith(
      'shared',
      'linked.md',
      expect.any(AbortSignal),
      spaceTransport,
      'source',
    );
    await press('Load media');
    await press('Save file');
    for (const request of [api.media, api.save]) {
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'shared',
        'linked.md',
        expect.any(AbortSignal),
        spaceTransport,
        'source',
      );
    }
    await press('Edit in this session');
    expect(openSpaceItemInSession).toHaveBeenCalledExactlyOnceWith({
      hostId: 'studio',
      spaceId: 'shared',
      path: 'linked.md',
      sessionId: 'source',
    });
    if (notice) expect(text()).toContain(notice);
    else expect(text()).not.toContain('Opened as preview only.');
  });

  it('previews a transcript file without offering edit when no handoff is available', async () => {
    await act(async () => root.render(<SpaceFileTab {...slotPropsFixture().props} space="personal" path="a.md" />));
    expect(text()).toContain('Secret words');
    expect(buttons('Edit in this session')).toHaveLength(0);
  });
});

describe('Space trash recovery', () => {
  const entry: SpaceTrashEntry = {
    entryId: 'deleted-file',
    kind: 'file',
    name: 'a.md',
    spaceId: 'personal',
    spaceLabel: 'Personal',
    originalPath: 'a.md',
    deletedAt: 1,
    itemCount: 1,
    size: 1,
  };

  it.each(['Undo', 'Restore'])('offers a copy after a collision from %s', async (action) => {
    api.deleteEntry.mockImplementation(async () => {
      api.trash = [entry];
      return entry;
    });
    api.restoreEntry
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Restore conflict', status: 409, code: 'conflict' }))
      .mockImplementationOnce(async () => {
        api.trash = [];
        return { restoredKind: 'file', spaceId: 'personal', path: 'a copy.md' };
      });
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await press('Files');
    await press('a.md');
    await deleteFile();
    if (action === 'Restore') await choose('More', 'Recently deleted');
    await press(action);
    expect(text()).toContain('Both copies are intact');
    await press('Restore as copy');
    expect(api.restoreEntry).toHaveBeenLastCalledWith(
      entry.entryId,
      { renameOnConflict: true },
      expect.any(AbortSignal),
      undefined,
    );
    expect(text()).not.toContain('Both copies are intact');
    expect(text()).toContain('Recently deleted is empty');
  });

  it.each([new Error('Disk busy'), new Error('Storage offline')])(
    'reports a localized restore failure inline in trash (%s)',
    async (failure) => {
      api.trash = [entry];
      api.restoreEntry.mockRejectedValue(failure);
      await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
      await choose('More', 'Recently deleted');
      await press('Restore');
      expect(buttons('Restore as copy')).toHaveLength(0);
      expect(text()).toContain('Item could not be restored.');
      await press('Close');
    },
  );

  it('does not purge until confirmed and removes the entry after confirmation', async () => {
    api.trash = [{ ...entry, kind: 'space', itemCount: 2 }];
    api.purge.mockImplementation(async () => {
      api.trash = [];
    });
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    await choose('More', 'Recently deleted');
    expect(text()).toContain('Space · 2 files');
    await choose('More', 'Permanently remove');
    expect(text()).toContain('This cannot be undone');
    await press('Cancel');
    expect(api.purge).not.toHaveBeenCalled();
    expect(text()).not.toContain('This cannot be undone');
    await choose('More', 'Permanently remove');
    await press('Permanently remove');
    expect(api.purge).toHaveBeenCalledExactlyOnceWith(entry.entryId, expect.any(AbortSignal), undefined);
    expect(text()).toContain('Recently deleted is empty');
  });
});

describe('SpaceHostPage native page-first workspace (Phase 4)', () => {
  it('retains inaccessible text for copying and retry, and discards it only on request', async () => {
    const onClose = vi.fn();
    const onDiscard = vi.fn();
    const onRetryAccess = vi.fn();
    const onSave = vi.fn();
    const props = {
      open: true,
      path: 'Private.md',
      onClose,
      onDiscard,
      onRetryAccess,
      onSave,
      onChangeText: vi.fn(),
      onReloadLatest: vi.fn(),
      onKeepMine: vi.fn(),
      onSaveAsCopy: vi.fn(),
      onRecreateHere: vi.fn(),
    };
    const draft = {
      key: 'draft',
      hostId: 'local',
      spaceId: 'personal',
      path: props.path,
      text: '# Unsaved',
      baseText: '# Saved',
      activationGeneration: 1,
      draftVersion: 1,
    };
    for (const status of ['denied', 'read_only'] as const) {
      await act(async () => root.render(<SpaceHostEditSheet {...props} draft={{ ...draft, status }} />));
      expect(document.querySelector('[data-copy-text="# Unsaved"]')).not.toBeNull();
      expect(buttons('Save')).toHaveLength(0);
      await press('Try again');
    }
    expect(onRetryAccess).toHaveBeenCalledTimes(2);
    await press('Discard');
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('lets the person cancel a conflict reload or confirm replacing their draft with the remote text', async () => {
    const remote = '# Remote';
    api.readSpaceText
      .mockResolvedValueOnce({ text: '# Saved', baseSha256: 'a'.repeat(64), byteLength: 7 })
      .mockResolvedValueOnce({ text: remote, baseSha256: 'b'.repeat(64), byteLength: 8 });
    api.writeSpaceFile.mockRejectedValueOnce(new SpaceApiError({ message: 'Changed', status: 409, code: 'conflict' }));
    await act(async () =>
      root.render(<SpaceHostPage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />),
    );
    await press('Edit');
    const area = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '# Local');
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await press('Save');
    await choose('Other options', 'Discard & reload');
    await press('Cancel');
    expect(area.value).toBe('# Local');
    expect(api.readSpaceText).toHaveBeenCalledTimes(1);
    await choose('Other options', 'Discard & reload');
    await press('Discard & reload');
    expect(area.value).toBe(remote);
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(1);
  });

  it('creates a page, edits in sheet with X-Expected-SHA256, guards dirty dismiss, and omits native Work in session CTA', async () => {
    api.list = () => Promise.resolve({ items: [], folders: [] });
    api.writeSpaceFile
      .mockImplementationOnce(async () => {
        api.list = () =>
          Promise.resolve({
            items: [
              { path: 'Untitled.md', name: 'Untitled.md', size: 12, modifiedAt: Date.parse('2026-12-06T01:00:00Z') },
            ],
            folders: [],
          });
        return {
          path: 'Untitled.md',
          size: 12,
          modifiedAt: '2026-12-06T01:00:00Z',
          sha256: sha256HexSync(new TextEncoder().encode('# Untitled\n\n')),
        };
      })
      .mockResolvedValueOnce({
        path: 'Untitled.md',
        size: 18,
        modifiedAt: '2026-12-06T01:01:00Z',
        sha256: sha256HexSync(new TextEncoder().encode('# Mobile note')),
      });

    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));
    // No Work in session CTA on native
    expect(text()).not.toContain('Work in session');

    await act(async () => {
      buttons('New page')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(1);
    expect(api.writeSpaceFile.mock.calls[0]?.[1]).toBe('Untitled.md');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[data-copy-text="@space:personal/Untitled.md"]')).not.toBeNull();
    expect(text()).not.toContain('Work in session');

    // Type into textarea -> dirty -> tapping Close triggers dirty-dismiss guard
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!;
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setVal.call(area, '# Mobile note');
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => buttons('Close')[0]!.click());
    expect(text()).toContain('Save changes before leaving?');

    // Save & continue sends exact X-Expected-SHA256
    await act(async () => {
      buttons('Save & close')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(2);
    expect(api.writeSpaceFile.mock.calls[1]?.[3]).toEqual({
      expectedSha256: sha256HexSync(new TextEncoder().encode('# Untitled\n\n')),
    });
  });

  it('falls back to read-only viewer when a Markdown page exceeds the 256 KiB native edit ceiling', async () => {
    api.readSpaceText.mockRejectedValueOnce(
      new SpaceApiError({
        message: 'This file exceeds the 256 KiB mobile editing limit.',
        status: 413,
        code: 'too_large',
      }),
    );
    await act(async () =>
      root.render(<SpaceHostPage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />),
    );
    expect(text()).toContain('256 KiB mobile editing limit');
    expect(buttons('Edit')).toHaveLength(0);
    // Fallback FileViewer still displays readable preview
    expect(text()).toContain('Secret words');
  });

  it('handles conflict recovery (Keep mine, Reload latest, Save mine as copy), missing recovery, and template creation', async () => {
    const baseSha = sha256HexSync(new TextEncoder().encode('# Original'));
    const remoteSha = sha256HexSync(new TextEncoder().encode('# Remote'));
    api.readSpaceText
      .mockResolvedValueOnce({ text: '# Original', baseSha256: baseSha, byteLength: 10 })
      .mockResolvedValueOnce({ text: '# Remote', baseSha256: remoteSha, byteLength: 8 })
      .mockResolvedValueOnce({ text: '# Remote', baseSha256: remoteSha, byteLength: 8 });
    api.writeSpaceFile
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Changed elsewhere', status: 409, code: 'conflict' }))
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Deleted elsewhere', status: 404, code: 'not_found' }))
      .mockResolvedValueOnce({
        path: 'a.md',
        size: 12,
        modifiedAt: '2026-12-06T02:00:00Z',
        sha256: sha256HexSync(new TextEncoder().encode('# My edition')),
      })
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Changed again', status: 409, code: 'conflict' }))
      .mockResolvedValueOnce({
        path: 'a (copy).md',
        size: 12,
        modifiedAt: '2026-12-06T02:01:00Z',
        sha256: sha256HexSync(new TextEncoder().encode('# My edition 2')),
      });

    await act(async () =>
      root.render(<SpaceHostPage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />),
    );
    await press('Edit');
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!;
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setVal.call(area, '# My edition');
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
    });

    // Save triggers 409 conflict
    await press('Save');
    expect(buttons('Other options')).toHaveLength(1);
    expect(text()).toContain('Save mine as copy');

    // Keep mine -> rebases and retries -> gets 404 missing
    await choose('Other options', 'Replace saved version');
    await press('Replace saved version');
    expect(text()).toContain('Recreate here');

    // Recreate here succeeds
    await act(async () => {
      buttons('Recreate here')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(3);

    // Edit again and trigger Save as copy via conflict
    const area2 = document.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      setVal.call(area2, '# My edition 2');
      area2.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      buttons('Save')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await act(async () => {
      buttons('Save mine as copy')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(5);
  });

  it('reloads the template catalog after closing a failed load', async () => {
    api.fetchSpaceTemplates
      .mockRejectedValueOnce(new Error('Host offline'))
      .mockResolvedValueOnce({ writable: true, canManage: false, templates: [] });
    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} spaceTransport={origin()} />));
    await press('From template');
    expect(text()).toContain('Could not load templates from this computer.');
    expect(buttons('Create')[0]?.disabled).toBe(true);
    await press('Cancel');
    await press('From template');
    expect(text()).not.toContain('Could not load templates');
    expect(text()).toContain('No templates can create files in a Space.');
    expect(buttons('Create')[0]?.disabled).toBe(true);
    expect(api.fetchSpaceTemplates).toHaveBeenCalledTimes(2);
    expect(api.requestSpaceTemplate).not.toHaveBeenCalled();
  });

  it('opens From template sheet and creates a page from a template', async () => {
    api.fetchSpaceTemplates.mockResolvedValue({
      writable: true,
      canManage: false,
      templates: [
        {
          set: 'notes',
          setLabel: 'Notes',
          name: 'meeting',
          description: 'Meeting notes',
          variablesSchema: { properties: { title: { description: 'Meeting title' } } },
        },
      ],
    });
    api.requestSpaceTemplate
      .mockResolvedValueOnce({ path: 'standup.md' })
      .mockResolvedValueOnce({ path: 'standup.md' });
    api.readSpaceText.mockResolvedValueOnce({
      text: '# Standup',
      baseSha256: sha256HexSync(new TextEncoder().encode('# Standup')),
      byteLength: 9,
    });

    await act(async () =>
      root.render(
        <SpaceHostPage
          {...slotPropsFixture().props}
          spaceTransport={{ hostId: 'h1', hostLabel: 'Mac', request: vi.fn() }}
        />,
      ),
    );
    await press('From template');
    expect(text()).toContain('meeting');
    await press('Create');
    expect(api.requestSpaceTemplate).toHaveBeenCalledTimes(2);
  });

  it('filters the page tree, adds a subpage, renames a leaf, edits it, and copies and deletes it', async () => {
    const sha = sha256HexSync(new TextEncoder().encode('# Parent'));
    const page = (path: string, size = 8, modifiedAt = 1) => ({
      path,
      name: path.split('/').at(-1)!,
      size,
      modifiedAt,
    });
    let items = [page('Parent.md'), page('Parent/Child.md'), page('Leaf.md')];
    api.list = async () => ({ items, folders: [{ path: 'Parent', name: 'Parent', modifiedAt: 1 }] });
    api.readSpaceText.mockResolvedValue({ text: '# Parent', baseSha256: sha, byteLength: 8 });
    api.writeSpaceFile
      .mockImplementationOnce(async () => {
        const path = 'Parent/Untitled.md';
        const modifiedAt = '2026-12-06T05:00:00Z';
        items = [...items, page(path, 12, Date.parse(modifiedAt))];
        return { path, size: 12, modifiedAt, sha256: sha };
      })
      .mockResolvedValueOnce({ path: 'LeafRenamed.md', size: 9, modifiedAt: 1, sha256: sha });
    api.renameSpaceEntry.mockImplementation(async () => {
      items = items.map((item) => (item.path === 'Leaf.md' ? page('LeafRenamed.md') : item));
      return { path: 'LeafRenamed.md', kind: 'file' };
    });
    api.deleteEntry.mockResolvedValue({
      entryId: 't-leaf',
      kind: 'file',
      name: 'Leaf.md',
      originalSpace: 'personal',
      originalPath: 'Leaf.md',
      deletedAt: '2026-12-06T05:00:00Z',
      itemCount: 1,
    });

    await act(async () => root.render(<SpaceHostPage {...slotPropsFixture().props} />));

    // Filter pages input
    const filter = document.querySelector<HTMLInputElement>('input[aria-label="Filter pages..."]')!;
    const setInput = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setInput.call(filter, 'Leaf');
      filter.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(text()).toContain('Leaf');

    // Clear filter and add subpage from Parent reader More menu
    await act(async () => {
      setInput.call(filter, '');
      filter.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await press('Parent');
    await choose('More', 'Add subpage');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(1);

    // Close edit sheet, go back, open Leaf.md, rename via SpaceNameSheet & save
    await press('Close');
    await press('Back');
    await press('Leaf');
    await choose('More', 'Rename page');
    const titleInput = document.querySelector<HTMLInputElement>('[role=dialog] input')!;
    await act(async () => {
      setInput.call(titleInput, 'LeafRenamed');
      titleInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await press('Rename', document.querySelector('[role=dialog]')!);
    expect(api.renameSpaceEntry).toHaveBeenCalledTimes(1);
    await press('Edit');
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!;
    const setArea = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setArea.call(area, '# Updated');
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      buttons('Save')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(api.renameSpaceEntry).toHaveBeenCalledTimes(1);
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(2);
    await press('Close');

    // Reader Copy reference and Delete
    expect(document.querySelector('[data-copy-text^="@space:personal/LeafRenamed"]')).not.toBeNull();
    await press('Copy');
    await deleteFile();
    expect(api.deleteEntry).toHaveBeenCalledTimes(1);
  });

  it('opens originating host Space from SpaceFileTab using current opened path and validates SpaceNameSheet', async () => {
    const { SpaceNameSheet, SpaceHostEditSheet } =
      await import('../../src/extensions/(frontend)/_components/SpaceHost.native');
    const openPage = vi.fn();
    const originHostId = '11111111-1111-4111-8111-111111111111';
    await act(async () =>
      root.render(
        <SpaceFileTab
          {...slotPropsFixture().props}
          space="personal"
          path="initial.md"
          openPage={openPage}
          spaceTransport={{ hostId: originHostId, hostLabel: 'Studio', request: vi.fn() }}
        />,
      ),
    );
    await press('Follow link');
    await press('Open in Space');
    expect(openPage).toHaveBeenCalledExactlyOnceWith(`${originHostId}/space`, 'space:personal/linked.md');

    // SpaceNameSheet empty validation & submit
    const onSubmit = vi.fn();
    await act(async () =>
      root.render(
        <SpaceNameSheet
          open
          title="New space"
          placeholder="Name"
          submitLabel="Create space"
          onClose={vi.fn()}
          onSubmit={onSubmit}
        />,
      ),
    );
    expect(buttons('Create space')[0]?.disabled).toBe(true);

    // SpaceHostEditSheet read_only, denied, and save error footers
    const onRetryAccess = vi.fn();
    const onSave = vi.fn().mockResolvedValue(false);
    await act(async () =>
      root.render(
        <SpaceHostEditSheet
          open
          path="Plan.md"
          draft={{
            key: 'h\npersonal\nPlan.md',
            hostId: 'h',
            spaceId: 'personal',
            path: 'Plan.md',
            text: '# Draft',
            baseText: '# Base',
            baseSha256: 'a'.repeat(64),
            status: 'read_only',
            activationGeneration: 1,
            draftVersion: 1,
          }}
          onClose={vi.fn()}
          onChangeText={vi.fn()}
          onSave={onSave}
          onReloadLatest={vi.fn()}
          onKeepMine={vi.fn()}
          onSaveAsCopy={vi.fn()}
          onRecreateHere={vi.fn()}
          onDiscard={vi.fn()}
          onRetryAccess={onRetryAccess}
        />,
      ),
    );
    expect(text()).toContain('This space is read-only.');
    await press('Try again');
    expect(onRetryAccess).toHaveBeenCalledTimes(1);

    await act(async () =>
      root.render(
        <SpaceHostEditSheet
          open
          path="Plan.md"
          draft={{
            key: 'h\npersonal\nPlan.md',
            hostId: 'h',
            spaceId: 'personal',
            path: 'Plan.md',
            text: '# Draft',
            baseText: '# Base',
            baseSha256: 'a'.repeat(64),
            status: 'error',
            failedOp: 'save',
            activationGeneration: 1,
            draftVersion: 1,
          }}
          onClose={vi.fn()}
          onChangeText={vi.fn()}
          onSave={onSave}
          onReloadLatest={vi.fn()}
          onKeepMine={vi.fn()}
          onSaveAsCopy={vi.fn()}
          onRecreateHere={vi.fn()}
          onDiscard={vi.fn()}
        />,
      ),
    );
    expect(text()).toContain("Couldn't save your changes.");
    await press('Try again');
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
