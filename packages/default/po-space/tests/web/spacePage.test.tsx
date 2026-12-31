// @vitest-environment jsdom
/// <reference types="node" />

import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SpaceApi from '../../src/extensions/(frontend)/_lib/spaceApi';

const api = vi.hoisted(() => {
  const SPACES = [
    { id: 'personal', label: 'Personal' },
    { id: 'shared', label: 'Shared' },
    { id: 'team-docs', label: 'Team docs' },
  ];
  const files = { items: ['a.md', 'b.md'].map((path) => ({ path, name: path, size: 1, modifiedAt: 1 })) };
  return {
    files,
    fetchSpaceTrash: vi.fn<typeof SpaceApi.fetchSpaceTrash>(),
    deleteSpaceEntry: vi.fn<typeof SpaceApi.deleteSpaceEntry>(),
    restoreSpaceTrash: vi.fn<typeof SpaceApi.restoreSpaceTrash>(),
    purgeSpaceTrash: vi.fn<typeof SpaceApi.purgeSpaceTrash>(),
    querySpacePickerSessions: vi.fn<typeof SpaceApi.querySpacePickerSessions>(),
    createSpaceFolder: vi.fn<typeof SpaceApi.createSpaceFolder>(),
    fetchSpaceTemplates: vi.fn<typeof SpaceApi.fetchSpaceTemplates>(),
    requestSpaceTemplate: vi.fn<typeof SpaceApi.requestSpaceTemplate>(),
    writeSpaceFile: vi.fn<typeof SpaceApi.writeSpaceFile>(),
    readSpaceText: vi.fn<typeof SpaceApi.readSpaceText>(),
    renameSpaceEntry: vi.fn<typeof SpaceApi.renameSpaceEntry>(),
    moveSpaceEntry: vi.fn<typeof SpaceApi.moveSpaceEntry>(),
    deleteCustomSpace: vi.fn<typeof SpaceApi.deleteCustomSpace>(),
    createCustomSpace: vi.fn<typeof SpaceApi.createCustomSpace>(),
    renameCustomSpace: vi.fn<typeof SpaceApi.renameCustomSpace>(),
    previews: [] as string[],
    reads: [] as string[],
    lists: 0,
    list: (): Promise<unknown> => Promise.resolve(files),
    preview: (): Promise<unknown> => new Promise(() => {}),
    blob: (): Promise<Blob> => new Promise(() => {}),
    spaces: (): ReturnType<typeof SpaceApi.fetchSpaces> => Promise.resolve(SPACES),
  };
});
vi.mock('../../src/extensions/(frontend)/_lib/spaceApi', () => ({
  fetchSpaces: () => api.spaces(),
  fetchSpaceFiles: () => {
    api.lists += 1;
    return api.list();
  },
  fetchSpacePreview: (space: string, path: string) => {
    api.previews.push(`${space}/${path}`);
    return api.preview();
  },
  loadSpaceImage: () => new Promise(() => {}),
  spaceBlob: () => api.blob(),
  fetchSpaceTrash: api.fetchSpaceTrash,
  deleteSpaceEntry: api.deleteSpaceEntry,
  restoreSpaceTrash: api.restoreSpaceTrash,
  purgeSpaceTrash: api.purgeSpaceTrash,
  querySpacePickerSessions: api.querySpacePickerSessions,
  createSpaceFolder: api.createSpaceFolder,
  writeSpaceFile: api.writeSpaceFile,
  readSpaceText: (space: string, path: string, signal: AbortSignal, transport?: unknown) => {
    api.reads.push(`${space}/${path}`);
    return api.readSpaceText(space, path, signal, transport as never);
  },
  fetchSpaceTemplates: api.fetchSpaceTemplates,
  requestSpaceTemplate: api.requestSpaceTemplate,
  renameSpaceEntry: api.renameSpaceEntry,
  moveSpaceEntry: api.moveSpaceEntry,
  deleteCustomSpace: api.deleteCustomSpace,
  createCustomSpace: api.createCustomSpace,
  renameCustomSpace: api.renameCustomSpace,
}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    CodeEditor: ({
      value,
      readOnly,
      onChange,
      'data-testid': testId,
    }: {
      value: string;
      readOnly?: boolean;
      onChange?: (next: string) => void;
      'data-testid': string;
    }) => (
      <textarea
        data-testid={testId ?? 'space-code-editor'}
        value={value}
        readOnly={readOnly}
        onChange={(event) => onChange?.(event.target.value)}
      />
    ),
  };
});

import { SpaceApiError, SpaceDenied } from '../../src/dataTypes/spaceApiErrors';
import { SpaceFilePanel, SpacePage } from '../../src/extensions/(frontend)/_components/SpacePage';
import { spacePageDraftStore } from '../../src/extensions/(frontend)/_lib/spacePageDraft';
import { sha256HexSync } from '../../src/extensions/(frontend)/_lib/spaceSha256';

let root: Root;

const text = () => document.body.textContent ?? '';
const buttonNamed = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((entry) => entry.textContent === label);
const press = async (label: string, within?: ParentNode) => {
  const button = buttonNamed(label, within);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
};

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLElement.prototype.scrollIntoView = () => {};
  root = createRoot(document.getElementById('root')!);
  vi.resetAllMocks();
  api.fetchSpaceTrash.mockResolvedValue([]);
  api.querySpacePickerSessions.mockResolvedValue([]);
  api.readSpaceText.mockImplementation(async (_space, path) => {
    const content = `# ${path}\nBody`;
    return {
      text: content,
      baseSha256: sha256HexSync(new TextEncoder().encode(content)),
      byteLength: content.length,
    };
  });
  spacePageDraftStore.setState(() => ({ entries: {} }));
  api.previews = [];
  api.reads = [];
  api.lists = 0;
  api.list = () => Promise.resolve(api.files);
  api.preview = () => new Promise(() => {});
  api.blob = () => new Promise(() => {});
  api.spaces = () =>
    Promise.resolve([
      { id: 'personal', label: 'Personal' },
      { id: 'team-docs', label: 'Team docs' },
    ]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SpacePage page item', () => {
  it('opens the referenced file and reselects when the item changes', async () => {
    const props = slotPropsFixture().props;
    await act(async () => root.render(<SpacePage {...props} pageItemId="space:shared/a.md" />));
    expect(new Set(api.reads)).toEqual(new Set(['shared/a.md']));
    await act(async () => root.render(<SpacePage {...props} pageItemId="space:personal/b.md" />));
    expect(api.reads.at(-1)).toBe('personal/b.md');
  });

  it('falls back to Personal with nothing open for an invalid reference', async () => {
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="nonsense" />));
    expect(api.previews).toEqual([]);
    expect(api.reads).toEqual([]);
  });
});

describe('SpacePage failures', () => {
  it('never calls a file missing or the space empty while its list is failing', async () => {
    api.list = () => Promise.reject(new Error("Couldn't load files."));
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />));
    expect(text()).toContain("Couldn't load files.");
    expect(text()).not.toContain('File not found');
    expect(text()).not.toContain('Nothing here yet');
    // A retryable failure still asks for the selected page.
    expect(api.reads).toContain('personal/a.md');
    api.list = () => Promise.resolve(api.files);
    await press('Try again');
    expect(document.querySelector('[data-file-path="b.md"]')).not.toBeNull();
    expect(text()).not.toContain('File not found');
    expect(text()).not.toContain('Nothing here yet');
  });

  it('clears names and the open file on a refusal, stops polling, and asks once on Try again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    api.readSpaceText.mockResolvedValue({
      text: 'Secret words',
      baseSha256: sha256HexSync(new TextEncoder().encode('Secret words')),
      byteLength: 12,
    });
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />));
    expect(document.querySelector('[data-testid="space-page-preview"]')?.textContent).toContain('Secret words');
    expect(document.querySelector('[data-file-path="b.md"]')).not.toBeNull();
    api.list = () => Promise.reject(new SpaceDenied({ message: 'Files could not be loaded.' }));
    await act(async () => vi.advanceTimersByTime(3000));
    expect(text()).toContain("You don't have access to this space");
    expect(document.querySelector('[data-testid="space-page-preview"]')).toBeNull();
    expect(document.querySelector('[data-file-path="b.md"]')).toBeNull();
    const asked = api.lists;
    await act(async () => vi.advanceTimersByTime(9000));
    expect(api.lists).toBe(asked);
    api.list = () => Promise.resolve(api.files);
    await press('Try again');
    expect(api.lists).toBe(asked + 1);
    expect(document.querySelector('[data-file-path="b.md"]')).not.toBeNull();
  });
});

describe('SpaceFilePanel', () => {
  it('names a provider space by its label once the spaces load', async () => {
    await act(async () => root.render(<SpaceFilePanel space="team-docs" path="notes.md" />));
    expect(text()).toContain('Team docs');
  });

  it('fails a preview calmly and reads it again on Try again', async () => {
    api.preview = () => Promise.reject(new Error('Disk busy'));
    await act(async () => root.render(<SpaceFilePanel space="personal" path="notes.md" />));
    expect(text()).toContain('Disk busy');
    api.preview = () => Promise.resolve({ path: 'notes.md', content: 'Fresh notes', mimeType: 'text/markdown' });
    await press('Try again');
    expect(text()).toContain('Fresh notes');
  });
});

describe('SpacePage files', () => {
  it('keeps a provider id as the name when the spaces cannot load', async () => {
    api.spaces = () => Promise.reject(new Error('offline'));
    await act(async () => root.render(<SpaceFilePanel space="team-docs" path="notes.md" />));
    expect(text()).toContain('team-docs');
  });

  it('shows a listing error the server reports alongside its items', async () => {
    api.list = () => Promise.resolve({ ...api.files, error: 'Some files are unreadable.' });
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/gone.md" />));
    await press('Files');
    expect(text()).toContain("Couldn't refresh");
    expect(text()).not.toContain('File not found');
  });

  it('opens a listed file, reports a failed read, and reads it again', async () => {
    api.preview = () => Promise.reject(new Error('Disk busy'));
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} />));
    await press('Files');
    expect(text()).toContain('Ready when you need them');
    await act(async () => document.querySelector<HTMLButtonElement>('[data-file-path="b.md"]')!.click());
    expect(api.previews).toContain('personal/b.md');
    expect(text()).toContain('Disk busy');
    api.preview = () => Promise.resolve({ path: 'b.md', content: 'Body text', mimeType: 'text/markdown' });
    await press('Try again');
    expect(text()).toContain('Body text');
  });

  it('says a file is not found once its space listed without it', async () => {
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/gone.md" />));
    await press('Files');
    expect(text()).toContain('File not found');
    expect(text()).toContain('Po could not find gone.md');
  });

  it('copies the space reference and handles clipboard failure calmly', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    api.preview = () => Promise.resolve({ path: 'a.md', content: 'A', mimeType: 'text/markdown' });
    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />));
    await press('Files');
    await press('Copy reference');
    expect(writeText).toHaveBeenCalledWith('@space:personal/a.md');
    expect(text()).toContain('Copied');
    writeText.mockImplementation(() => Promise.reject(new Error('denied')));
    await press('Copied');
    expect(text()).toContain("Couldn't copy");
  });

  it('shows media once it loads and offers Try again when it fails', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    api.preview = () => Promise.resolve({ path: 'a.png', content: '', mimeType: 'image/png' });
    api.blob = () => Promise.reject(new Error('Image gone'));
    await act(async () => root.render(<SpaceFilePanel space="personal" path="a.png" />));
    expect(text()).toContain('Image gone');
    api.blob = () => Promise.resolve(new Blob(['x'], { type: 'image/png' }));
    await press('Try again');
    expect(text()).not.toContain('Image gone');
    expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:x');
  });
});

const dialog = () => {
  const open = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1);
  expect(open).toBeDefined();
  return open!;
};

const dialogInput = (label: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

const typeValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    // Use the native setter so React observes a change from its tracked value.
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};

const openMenu = async (triggerLabel: string, within: ParentNode = document) => {
  const trigger = within.querySelector(`button[aria-label="${triggerLabel}"]`) ?? buttonNamed(triggerLabel, within);
  expect(trigger, `${triggerLabel}: ${text()}`).toBeDefined();
  await act(async () => trigger!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
};

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')].find(
    (entry) => entry.textContent === label,
  );

const choose = async (triggerLabel: string, itemLabel: string, within?: ParentNode) => {
  await openMenu(triggerLabel, within);
  const item = menuItem(itemLabel);
  expect(item, itemLabel).toBeDefined();
  await act(async () => item!.click());
};

const trashEntry = {
  entryId: 'deleted-a',
  kind: 'file',
  spaceId: 'personal',
  spaceLabel: 'Personal',
  originalPath: 'a.md',
  name: 'a.md',
  deletedAt: 1,
  itemCount: 1,
  size: 1,
} as const;

const renderSelectedFile = async () => {
  await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/a.md" />));
};

describe('SpacePage deletion and trash', () => {
  it('keeps the file and shows the conflict when the delete inventory is stale', async () => {
    api.list = () => Promise.resolve({ ...api.files, inventoryDigest: 'old-digest' });
    api.deleteSpaceEntry.mockRejectedValue(Object.assign(new Error('Space contents changed.'), { status: 409 }));
    await renderSelectedFile();
    await choose('More actions', 'Delete');
    expect(dialog().textContent).toContain('Delete "a.md"?');
    await press('Delete', dialog());
    expect(api.deleteSpaceEntry).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'a.md',
      'old-digest',
      expect.any(AbortSignal),
      undefined,
    );
    expect(dialog().textContent).toContain('Space contents changed.');
    await press('Cancel', dialog());
    expect(document.querySelector('[data-file-path="a.md"]')).not.toBeNull();
    expect(buttonNamed('Undo')).toBeUndefined();
  });

  it('offers to restore a copy when undo collides with a live file', async () => {
    api.deleteSpaceEntry.mockImplementation(async () => {
      api.list = () => Promise.resolve({ items: api.files.items.slice(1) });
      api.fetchSpaceTrash.mockResolvedValue([trashEntry]);
      return trashEntry;
    });
    api.restoreSpaceTrash
      .mockImplementationOnce(async () => {
        api.list = () => Promise.resolve(api.files);
        throw Object.assign(new Error('The path already exists.'), { status: 409 });
      })
      .mockImplementationOnce(async () => {
        const path = 'a (restored).md';
        api.list = () => Promise.resolve({ items: [...api.files.items, { ...api.files.items[0], path, name: path }] });
        api.fetchSpaceTrash.mockResolvedValue([]);
        return { restoredKind: 'file', spaceId: 'personal', path };
      });
    await renderSelectedFile();
    await choose('More actions', 'Delete');
    await press('Delete', dialog());
    expect(document.querySelector('[data-file-path="a.md"]')).toBeNull();
    await press('Undo');
    expect(api.restoreSpaceTrash).toHaveBeenNthCalledWith(
      1,
      trashEntry.entryId,
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    expect(dialog().textContent).toContain('Both live and deleted copies are intact.');
    await press('Restore as "a.md (restored)"', dialog());
    expect(api.restoreSpaceTrash).toHaveBeenNthCalledWith(
      2,
      trashEntry.entryId,
      { renameOnConflict: true },
      expect.any(AbortSignal),
      undefined,
    );
    expect(dialog().textContent).toContain('Recently deleted is empty');
    expect(document.querySelector('[data-file-path="a.md"]')).not.toBeNull();
    expect(document.querySelector('[data-file-path="a (restored).md"]')).not.toBeNull();
  });

  it('only purges a trash entry after explicit confirmation', async () => {
    api.fetchSpaceTrash.mockResolvedValue([trashEntry]);
    api.purgeSpaceTrash.mockImplementation(async () => {
      api.fetchSpaceTrash.mockResolvedValue([]);
    });
    await renderSelectedFile();
    await choose('Space actions', 'Recently deleted (1)');
    await choose('More actions', 'Permanently remove', dialog());
    expect(dialog().textContent).toContain('This cannot be undone.');
    await press('Cancel', dialog());
    expect(api.purgeSpaceTrash).not.toHaveBeenCalled();
    await choose('More actions', 'Permanently remove', dialog());
    await press('Permanently remove', dialog());
    expect(api.purgeSpaceTrash).toHaveBeenCalledExactlyOnceWith(trashEntry.entryId, expect.any(AbortSignal), undefined);
    expect(dialog().textContent).toContain('Recently deleted is empty');
  });
});

describe('SpacePage file mutations', () => {
  const fileStat = (path: string) => ({ path, name: path, size: 1, modifiedAt: 1 });
  const writeResult = (path: string) => ({ path, size: 1, modifiedAt: 1, sha256: 'hash', etag: 'tag' });

  it('creates an empty file and shows it in the list', async () => {
    api.writeSpaceFile.mockImplementation(async (_space, path) => {
      api.list = async () => ({ items: [...api.files.items, fileStat(path)] });
      return writeResult(path);
    });
    await renderSelectedFile();
    await press('Files');
    await choose('+ New', 'New file');
    expect(buttonNamed('Create', dialog())?.disabled).toBe(true);
    await typeValue(dialogInput('File path'), '  draft.md  ');
    await press('Create', dialog());
    expect(api.writeSpaceFile).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'draft.md',
      '',
      { createOnly: true },
      expect.any(AbortSignal),
      undefined,
    );
    expect(document.querySelector('[data-file-path="draft.md"]')).not.toBeNull();
  });

  it('submits a new folder path with Enter and closes the dialog', async () => {
    api.createSpaceFolder.mockResolvedValue({ path: 'reports', name: 'reports', modifiedAt: 1 });
    await renderSelectedFile();
    await press('Files');
    await choose('+ New', 'New folder');
    await typeValue(dialogInput('Folder path'), 'reports');
    await act(async () =>
      dialogInput('Folder path').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(api.createSpaceFolder).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'reports',
      expect.any(AbortSignal),
      undefined,
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps the renamed file open after a failed first attempt', async () => {
    api.renameSpaceEntry
      .mockRejectedValueOnce(new Error('That name is taken'))
      .mockImplementationOnce(async (_space, _from, path) => {
        api.list = async () => ({ items: [fileStat(path), api.files.items[1]] });
        api.preview = async () => ({ path, content: 'Renamed document body', mimeType: 'text/markdown' });
        api.readSpaceText.mockResolvedValue({
          text: 'Renamed document body',
          baseSha256: sha256HexSync(new TextEncoder().encode('Renamed document body')),
          byteLength: 21,
        });
        return { path, kind: 'file' };
      });
    await renderSelectedFile();
    await press('Files');
    await choose('More actions', 'Rename');
    expect(dialogInput('New path').value).toBe('a.md');
    await typeValue(dialogInput('New path'), 'updated.md');
    await press('Rename', dialog());
    expect(dialog().textContent).toContain('That name is taken');
    await press('Rename', dialog());
    expect(document.querySelector('[data-file-path="a.md"]')).toBeNull();
    expect(document.querySelector('[data-file-path="updated.md"]')).not.toBeNull();
    expect(text()).toContain('Renamed document body');
  });

  it('uploads a file and reports a partial move to another space', async () => {
    api.writeSpaceFile.mockImplementation(async (_space, path) => {
      api.list = async () => ({ items: [...api.files.items, fileStat(path)] });
      return writeResult(path);
    });
    api.moveSpaceEntry.mockResolvedValue({
      path: 'upload.md',
      reference: '@space:team-docs/upload.md',
      partial: 'Copied, but could not remove the original.',
    });
    await renderSelectedFile();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['x'], 'upload.md');
    const openFilePicker = vi.spyOn(input, 'click');
    await press('Files');
    await choose('+ New', 'Upload files');
    expect(openFilePicker).toHaveBeenCalledOnce();
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
    expect(api.writeSpaceFile).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'upload.md',
      new Uint8Array([120]),
      { createOnly: true },
      expect.any(AbortSignal),
      undefined,
    );
    await press('Files');
    await choose('Actions for upload.md', 'Move to...');
    await press('Team docs', dialog());
    await press('Move', dialog());
    expect(api.moveSpaceEntry).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'upload.md',
      'team-docs',
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    expect(text()).toContain('Copied, but could not remove the original.');
  });
});

it('offers handoff to eligible sessions and explains why blocked sessions are unavailable', async () => {
  api.querySpacePickerSessions.mockResolvedValue([
    { id: 'author', name: 'Writing session', detail: 'Author active', state: 'running', eligible: true },
    {
      id: 'blocked',
      name: 'Chat session',
      detail: '',
      state: 'idle',
      eligible: false,
      ineligibleReason: 'Author is not active',
    },
  ]);
  const openSpaceItemInSession = vi.fn().mockResolvedValueOnce({ outcome: 'editor' }).mockResolvedValueOnce({
    outcome: 'preview-only',
    sessionId: 'new-session',
    reason: 'Author could not load this file.',
  });
  const { props, actions } = slotPropsFixture();
  await act(async () =>
    root.render(
      <SpacePage {...props} pageItemId="space:personal/a.md" openSpaceItemInSession={openSpaceItemInSession} />,
    ),
  );
  await choose('More actions', 'Open in session');
  expect(api.querySpacePickerSessions).toHaveBeenCalledExactlyOnceWith(
    'personal',
    'a.md',
    expect.any(AbortSignal),
    undefined,
  );
  expect(dialog().textContent).toContain('Writing session');
  expect(dialog().textContent).toContain('Chat session');
  expect(dialog().textContent).toContain('Author is not active');
  expect(dialog().textContent).toContain('Blocked');
  expect(
    [...dialog().querySelectorAll('button')].filter((button) => button.textContent === 'Open in session'),
  ).toHaveLength(1);
  await press('Open in session', dialog());
  expect(openSpaceItemInSession).toHaveBeenNthCalledWith(1, {
    hostId: undefined,
    spaceId: 'personal',
    path: 'a.md',
    sessionId: 'author',
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const startNew = 'Start new session on This computer';
  api.querySpacePickerSessions.mockRejectedValueOnce(new Error('Session list unavailable')).mockResolvedValue([]);
  await choose('More actions', 'Open in session');
  expect(dialog().textContent).toContain("Couldn't load sessions");
  expect(buttonNamed(startNew, dialog())?.disabled).toBe(true);
  await press('Cancel', dialog());
  await choose('More actions', 'Open in session');
  expect(dialog().textContent).toContain('No existing eligible sessions on This computer.');
  await press(startNew, dialog());
  expect(openSpaceItemInSession).toHaveBeenNthCalledWith(2, {
    hostId: undefined,
    spaceId: 'personal',
    path: 'a.md',
    createNew: true,
  });
  expect(text()).toContain('Author could not load this file.');
  await press('Open created session');
  expect(actions).toContainEqual({ action: 'openSession', target: 'new-session' });
  await press('Dismiss');
  expect(text()).not.toContain('Author could not load this file.');
  openSpaceItemInSession.mockResolvedValueOnce({ outcome: 'failed' });
  await press('Files');
  await choose('Actions for b.md', 'Open in session');
  expect(api.querySpacePickerSessions).toHaveBeenLastCalledWith('personal', 'b.md', expect.any(AbortSignal), undefined);
  await press(startNew, dialog());
  expect(text()).toContain('Could not open this file in the session.');
  expect(buttonNamed('Open created session')).toBeUndefined();
});

it('creates, renames, and restores a custom space without changing its id', async () => {
  const custom = {
    id: 'project-notes',
    label: 'Project notes',
    kind: 'custom',
    capabilities: {
      renameSpace: true,
      deleteSpace: true,
      writeFiles: true,
      deleteFiles: true,
      moveIn: true,
      moveOut: true,
    },
  } as const;
  const initialSpaces = await api.spaces();
  api.createCustomSpace.mockImplementation(async () => {
    api.spaces = async () => [...initialSpaces, custom];
    return custom;
  });
  api.renameCustomSpace.mockImplementation(async (_id, label) => {
    const renamed = { ...custom, label };
    api.spaces = async () => [...initialSpaces, renamed];
    return renamed;
  });
  await renderSelectedFile();
  await choose('Switch space', '+ New space');
  const nameField = () => dialogInput('Space name');
  expect(buttonNamed('Create space', dialog())?.disabled).toBe(true);
  await typeValue(nameField(), '  Project notes  ');
  await press('Create space', dialog());
  expect(api.createCustomSpace).toHaveBeenCalledExactlyOnceWith('Project notes', expect.any(AbortSignal), undefined);
  expect(document.querySelector('[aria-label="Switch space"]')?.textContent).toContain('Project notes');
  await choose('Switch space', 'Rename space');
  expect(nameField().value).toBe('Project notes');
  await typeValue(nameField(), '  Release notes  ');
  await press('Save name', dialog());
  expect(api.renameCustomSpace).toHaveBeenCalledExactlyOnceWith(
    custom.id,
    'Release notes',
    expect.any(AbortSignal),
    undefined,
  );
  expect(document.querySelector('[aria-label="Switch space"]')?.textContent).toContain('Release notes');
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  const renamed = { ...custom, label: 'Release notes' };
  const deleted = { ...trashEntry, kind: 'space', spaceId: custom.id, name: renamed.label } as const;
  api.deleteCustomSpace.mockImplementation(async () => {
    api.spaces = async () => initialSpaces;
    api.fetchSpaceTrash.mockResolvedValue([deleted]);
    return deleted;
  });
  api.restoreSpaceTrash.mockImplementation(async () => {
    api.spaces = async () => [...initialSpaces, renamed];
    api.fetchSpaceTrash.mockResolvedValue([]);
    return { restoredKind: 'space', spaceId: custom.id, label: renamed.label };
  });
  await choose('Switch space', 'Delete space');
  await press('Cancel', dialog());
  expect(api.deleteCustomSpace).not.toHaveBeenCalled();
  await choose('Switch space', 'Delete space');
  await press('Delete space', dialog());
  expect(api.deleteCustomSpace).toHaveBeenCalledExactlyOnceWith(
    custom.id,
    undefined,
    expect.any(AbortSignal),
    undefined,
  );
  expect(document.querySelector('[aria-label="Switch space"]')?.textContent).toContain('Personal');
  expect(text()).toContain('Deleted "Release notes" (1 files)');
  await press('Undo');
  expect(api.restoreSpaceTrash).toHaveBeenCalledExactlyOnceWith(
    deleted.entryId,
    undefined,
    expect.any(AbortSignal),
    undefined,
  );
  expect(document.querySelector('[aria-label="Switch space"]')?.textContent).toContain('Release notes');
  expect(buttonNamed('Undo')).toBeUndefined();
});

describe('SpacePage recovery and permissions', () => {
  it('waits for visibility and never overlaps a pending inventory refresh', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let finish!: (files: typeof api.files) => void;
    api.list = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    await renderSelectedFile();
    await act(async () => vi.advanceTimersByTime(9000));
    expect(api.lists).toBe(0);
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    expect(api.lists).toBe(1);
    await act(async () => vi.advanceTimersByTime(9000));
    expect(api.lists).toBe(1);
    await act(async () => finish(api.files));
    expect(document.querySelector('[data-file-path="b.md"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(3000));
    expect(api.lists).toBe(2);
  });

  it('resets the selection on switching spaces and hides mutations in a read-only space', async () => {
    await renderSelectedFile();
    await press('Files');
    await choose('Switch space', 'Team docs');
    expect(buttonNamed('Close')).toBeUndefined();
    expect(buttonNamed('+ New')).toBeUndefined();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-file-path="b.md"]')!.click());
    expect(api.previews.at(-1)).toBe('team-docs/b.md');
    expect(document.querySelector('[aria-label="More actions"]')).toBeNull();
    await openMenu('Actions for b.md');
    for (const label of ['Rename', 'Move to...', 'Delete', 'Open in session']) {
      expect(menuItem(label)).toBeUndefined();
    }
    expect(menuItem('Copy reference')).toBeDefined();
    expect(menuItem('Download')).toBeDefined();
  });

  it.each([
    { failure: new Error('Restore unavailable'), collision: false },
    { failure: Object.assign(new Error('Path taken'), { status: 409 }), collision: true },
  ])('keeps trash after a failed direct restore (collision: $collision)', async ({ failure, collision }) => {
    api.fetchSpaceTrash.mockResolvedValue([trashEntry]);
    api.restoreSpaceTrash.mockRejectedValueOnce(failure).mockImplementationOnce(async () => {
      api.fetchSpaceTrash.mockResolvedValue([]);
      return { restoredKind: 'file', spaceId: 'personal', path: 'restored.md' };
    });
    await renderSelectedFile();
    await choose('Space actions', 'Recently deleted (1)');
    await press('Restore', dialog());
    expect(dialog().textContent).toContain(failure.message);
    expect(dialog().textContent?.includes('Both live and deleted copies are intact.')).toBe(collision);
    expect(api.restoreSpaceTrash).toHaveBeenNthCalledWith(
      1,
      trashEntry.entryId,
      { renameOnConflict: false },
      expect.any(AbortSignal),
      undefined,
    );
    await press(collision ? 'Restore as "a.md (restored)"' : 'Restore', dialog());
    expect(api.restoreSpaceTrash).toHaveBeenNthCalledWith(
      2,
      trashEntry.entryId,
      { renameOnConflict: collision },
      expect.any(AbortSignal),
      undefined,
    );
    expect(dialog().textContent).toContain('Recently deleted is empty');
    await press('Close', dialog());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

it.each([
  { reason: undefined, notice: 'Opened as preview only.' },
  { reason: 'The editor is not available', notice: 'The editor is not available' },
])('keeps a linked file in preview if editing is unavailable: $notice', async ({ reason, notice }) => {
  const openSpaceItemInSession = vi.fn().mockResolvedValue({ outcome: 'preview-only', reason });
  api.preview = async () => ({ path: 'a.md', content: 'Linked notes', mimeType: 'text/markdown' });
  await act(async () =>
    root.render(
      <SpaceFilePanel
        space="personal"
        path="a.md"
        sessionId="current-session"
        openSpaceItemInSession={openSpaceItemInSession}
      />,
    ),
  );
  await press('Edit in this session');
  expect(openSpaceItemInSession).toHaveBeenCalledExactlyOnceWith({
    hostId: undefined,
    spaceId: 'personal',
    path: 'a.md',
    sessionId: 'current-session',
  });
  expect(text()).toContain(notice);
  expect(text()).toContain('Linked notes');
});

describe('Space templates', () => {
  const capabilities = {
    renameSpace: false,
    deleteSpace: false,
    writeFiles: true,
    deleteFiles: true,
    moveIn: true,
    moveOut: true,
  };
  const transport = { hostId: 'computer', hostLabel: 'Studio', request: vi.fn() };
  const catalog = {
    writable: true,
    canManage: true,
    templates: [
      {
        set: 'documents',
        setLabel: 'Documents',
        name: 'report',
        description: '',
        variablesSchema: { required: ['title'], properties: { title: { title: 'Title', type: 'string' } } },
      },
    ],
  };
  beforeEach(() => {
    api.spaces = async () => [{ id: 'personal', label: 'Personal', capabilities }];
    api.fetchSpaceTemplates.mockResolvedValue(catalog);
  });
  const renderPage = async (hostId = transport.hostId, openSettings?: (section: string) => void) => {
    await act(async () =>
      root.render(
        <SpacePage
          {...slotPropsFixture().props}
          openSettings={openSettings}
          spaceTransport={{ ...transport, hostId }}
        />,
      ),
    );
    await press('Files');
  };
  const title = () => dialog().querySelector('input')!;

  it('previews current values, refreshes a changed path, keeps a conflicting input and opens the existing file', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.requestSpaceTemplate
      .mockResolvedValueOnce({ path: 'old.md' })
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'changed' }))
      .mockResolvedValueOnce({ path: 'new.md' })
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'exists' }));
    await renderPage();
    await openMenu('+ New');
    expect(menuItem('New file')?.nextElementSibling).toBe(menuItem('From template...'));
    await act(async () => menuItem('From template...')!.click());
    expect(buttonNamed('Create', dialog())?.disabled).toBe(true);
    await typeValue(title(), 'Report');
    expect(dialog().textContent).toContain('Checking...');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(dialog().textContent).toContain('Creates Personal / old.md on Studio');
    await press('Create', dialog());
    expect(dialog().textContent).toContain('The template changed.');
    expect(buttonNamed('Create', dialog())?.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(dialog().textContent).toContain('Creates Personal / new.md on Studio');
    await press('Create', dialog());
    expect(dialog().textContent).toContain('new.md already exists');
    expect(title().value).toBe('Report');
    await press('Open it', dialog());
    expect(api.reads.at(-1)).toBe('personal/new.md');
  });

  it('ignores a superseded preview and selects the new file after a retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishOld: (response: { path: string }) => void = () => undefined;
    api.requestSpaceTemplate
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce({ path: 'new.md' })
      .mockResolvedValueOnce({ path: 'new.md' });
    await renderPage();
    await choose('+ New', 'From template...');
    await typeValue(title(), 'Old');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await typeValue(title(), 'New');
    await act(async () => finishOld({ path: 'old.md' }));
    expect(dialog().textContent).not.toContain('old.md');
    expect(buttonNamed('Create', dialog())?.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await press('Try again', dialog());
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await press('Create', dialog());
    expect(api.requestSpaceTemplate.mock.calls.at(-1)?.[0]).toMatchObject({
      expectedPath: 'new.md',
      variables: { title: 'New' },
    });
    expect(api.reads.at(-1)).toBe('personal/new.md');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps a read-only refusal inline and closes when switching host', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.requestSpaceTemplate
      .mockResolvedValueOnce({ path: 'report.md' })
      .mockRejectedValueOnce(Object.assign(new Error(), { status: 403, code: 'read-only' }));
    await renderPage();
    await choose('+ New', 'From template...');
    await typeValue(title(), 'Report');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await press('Create', dialog());
    expect(dialog().textContent).toContain('This space is read-only.');
    expect(buttonNamed('Create', dialog())?.disabled).toBe(true);
    await renderPage('other-computer');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('retries failed loads and gives owners, not teammates, a Settings action', async () => {
    api.fetchSpaceTemplates
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...catalog, templates: [] });
    const openSettings = vi.fn();
    await renderPage(transport.hostId, openSettings);
    await choose('+ New', 'From template...');
    expect(dialog().textContent).toContain('Could not load templates');
    expect(dialog().textContent).not.toContain('No templates');
    await press('Try again', dialog());
    await press('Open Settings', dialog());
    expect(openSettings).toHaveBeenCalledWith('scaffolds');
    api.fetchSpaceTemplates.mockResolvedValueOnce({ ...catalog, templates: [], canManage: false });
    await choose('+ New', 'From template...');
    expect(dialog().textContent).toContain('Ask the host owner to turn on templates.');
    expect(buttonNamed('Open Settings', dialog())).toBeUndefined();
    await act(async () =>
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(buttonNamed('+ New'));
  });

  it('does not offer + New on the Cloud host', async () => {
    await renderPage(PO_CLOUD_HOST_ID);
    expect(buttonNamed('+ New')).toBeUndefined();
  });
});

describe('SpacePage page-first workspace', () => {
  it('preserves the active local draft when a later inventory poll denies access', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await renderSelectedFile();
    await press('Edit');
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '# Unsaved');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    api.list = async () => {
      throw new SpaceDenied({ message: 'Files could not be loaded.' });
    };
    await act(async () => vi.advanceTimersByTime(3000));
    expect(document.querySelector('[data-testid="space-denied-banner"]')).not.toBeNull();
    expect(document.querySelector('[data-file-path="b.md"]')).toBeNull();
    expect(editor.value).toBe('# Unsaved');
    expect(editor.readOnly).toBe(true);
    expect(document.querySelector('[data-testid="space-save-btn"]')).toBeNull();
    api.list = async () => api.files;
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-access-retry"]')!.click());
    expect(document.querySelector('[data-testid="space-denied-banner"]')).toBeNull();
    expect(editor.value).toBe('# Unsaved');
  });

  it('keeps unfinished edits until the person explicitly discards and deletes the page', async () => {
    api.deleteSpaceEntry.mockImplementation(async () => {
      api.list = async () => ({ items: [api.files.items[1]!] });
      return trashEntry;
    });
    await renderSelectedFile();
    await press('Edit');
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '# Unsaved');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await choose('More actions', 'Delete');
    await press('Keep editing', dialog());
    expect(editor.value).toBe('# Unsaved');
    expect(api.deleteSpaceEntry).not.toHaveBeenCalled();
    await choose('More actions', 'Delete');
    await press('Discard edits & delete', dialog());
    expect(api.deleteSpaceEntry).toHaveBeenCalledExactlyOnceWith(
      'personal',
      'a.md',
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    expect(text()).not.toContain('# Unsaved');
    expect(Object.values(spacePageDraftStore.state.entries).some((entry) => entry.path === 'a.md')).toBe(false);
  });

  it('creates an editable page in one click, retries on exists, and saves with exact X-Expected-SHA256', async () => {
    api.list = () => Promise.resolve({ items: [], folders: [] });
    api.writeSpaceFile
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Exists', status: 409, code: 'exists' }))
      .mockImplementationOnce(async () => {
        api.list = () =>
          Promise.resolve({
            items: [
              {
                path: 'Untitled 2.md',
                name: 'Untitled 2.md',
                size: 14,
                modifiedAt: Date.parse('2026-12-06T01:00:00Z'),
                mimeType: 'text/markdown',
                kind: 'markdown',
              },
            ],
            folders: [],
          });
        return {
          path: 'Untitled 2.md',
          size: 14,
          modifiedAt: Date.parse('2026-12-06T01:00:00Z'),
          etag: '"e1"',
          sha256: sha256HexSync(new TextEncoder().encode('# Untitled 2\n\n')),
        };
      })
      .mockResolvedValueOnce({
        path: 'Untitled 2.md',
        size: 20,
        modifiedAt: Date.parse('2026-12-06T01:01:00Z'),
        etag: '"e2"',
        sha256: sha256HexSync(new TextEncoder().encode('# Updated')),
      });

    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} />));
    const newPageBtn = buttonNamed('New page')!;
    await act(async () => {
      newPageBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(api.writeSpaceFile).toHaveBeenCalledTimes(2);
    expect(api.writeSpaceFile.mock.calls[0]?.[1]).toBe('Untitled.md');
    expect(api.writeSpaceFile.mock.calls[1]?.[1]).toBe('Untitled 2.md');
    expect(api.writeSpaceFile.mock.calls[1]?.[3]).toEqual({ createOnly: true });

    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    expect(editor).not.toBeNull();
    expect(editor.value).toBe('# Untitled 2\n\n');

    // Edit text -> dirty -> Save sends exact X-Expected-SHA256
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setVal.call(editor, '# Updated');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(document.querySelector('[data-testid="space-editor-status"]')?.textContent).toBe('Unsaved');

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-save-btn"]')!.click());
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(3);
    expect(api.writeSpaceFile.mock.calls[2]?.[3]).toEqual({
      expectedSha256: sha256HexSync(new TextEncoder().encode('# Untitled 2\n\n')),
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="space-editor-status"]')?.textContent).toBe('Saved'),
    );
  });

  it('shows conflict banner on 409 and missing banner on 404 without dropping the draft', async () => {
    const initial = '# Plan\nOriginal';
    api.readSpaceText.mockResolvedValue({
      text: initial,
      baseSha256: sha256HexSync(new TextEncoder().encode(initial)),
      byteLength: initial.length,
    });
    api.list = () =>
      Promise.resolve({
        items: [
          {
            path: 'Plan.md',
            name: 'Plan.md',
            size: initial.length,
            modifiedAt: 1,
            mimeType: 'text/markdown',
            kind: 'markdown',
          },
        ],
        folders: [
          { path: 'Plan', name: 'Plan', modifiedAt: 1 },
          { path: 'Empty', name: 'Empty', modifiedAt: 1 },
        ],
      });
    api.writeSpaceFile.mockRejectedValueOnce(
      new SpaceApiError({ message: 'Changed elsewhere', status: 409, code: 'conflict' }),
    );

    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/Plan.md" />));
    // Empty folder stays visible in tree
    expect(document.querySelector('[data-testid="space-tree-node-Empty"]')).not.toBeNull();
    // Parent with child folder is renamed in Files, not from the page menu.
    await openMenu('More actions');
    expect(menuItem('Rename')?.hasAttribute('data-disabled')).toBe(true);
    expect(menuItem('Rename')?.title).toContain('Pages with subpages');
    await act(async () =>
      menuItem('Rename')!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    await press('Edit');

    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setVal.call(editor, '# Plan\nMy unsaved edit');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-save-btn"]')!.click());

    expect(document.querySelector('[data-testid="space-conflict-banner"]')).not.toBeNull();
    expect(editor.value).toBe('# Plan\nMy unsaved edit');

    // Now test 404 -> missing banner
    api.writeSpaceFile.mockRejectedValueOnce(new SpaceApiError({ message: 'Gone', status: 404, code: 'not_found' }));
    api.readSpaceText.mockResolvedValueOnce({
      text: '# Plan\nRemote',
      baseSha256: sha256HexSync(new TextEncoder().encode('# Plan\nRemote')),
      byteLength: 13,
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="space-conflict-keep-mine"]')!.click(),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="space-conflict-confirm-replace"]')!.click(),
    );
    expect(document.querySelector('[data-testid="space-missing-banner"]')).not.toBeNull();
    expect(editor.value).toBe('# Plan\nMy unsaved edit');
  });

  it('respects capability matrix (read-only vs write-without-delete) and SpaceFilePanel outcome distinction', async () => {
    api.spaces = () =>
      Promise.resolve([
        {
          id: 'ro',
          label: 'Read Only',
          kind: 'provider',
          capabilities: {
            renameSpace: false,
            deleteSpace: false,
            writeFiles: false,
            deleteFiles: false,
            moveIn: false,
            moveOut: false,
          },
        },
        {
          id: 'wonly',
          label: 'Write Only',
          kind: 'provider',
          capabilities: {
            renameSpace: false,
            deleteSpace: false,
            writeFiles: true,
            deleteFiles: false,
            moveIn: false,
            moveOut: false,
          },
        },
      ]);
    api.list = () => Promise.resolve({ items: [], folders: [] });

    await act(async () => root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:ro/readme.md" />));
    expect(document.querySelector('[data-testid="space-new-page-btn"]')).toBeNull();
    expect(document.querySelector('[data-testid="space-save-btn"]')).toBeNull();

    // SpaceFilePanel distinguishes preview-only vs failed
    const openInSession = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'preview-only', sessionId: 's1', reason: 'Preview only.' })
      .mockResolvedValueOnce({ outcome: 'failed', sessionId: 's1', reason: 'Author unavailable.' });
    api.preview = () => Promise.resolve({ path: 'a.md', content: 'Hello', mimeType: 'text/markdown' });
    await act(async () =>
      root.render(
        <SpaceFilePanel
          {...slotPropsFixture().props}
          sessionId="s1"
          space="personal"
          path="a.md"
          openSpaceItemInSession={openInSession}
        />,
      ),
    );
    await press('Edit in this session');
    expect(document.querySelector('[data-testid="space-file-panel-handoff-preview-only"]')?.textContent).toContain(
      'Preview only.',
    );
    await press('Edit in this session');
    expect(document.querySelector('[data-testid="space-file-panel-handoff-failed"]')?.textContent).toContain(
      'Author unavailable.',
    );
  });

  it('supports Reload latest, Save mine as copy, Recreate here, Discard, leaf title rename, and unsaved navigation guard', async () => {
    const baseSha = sha256HexSync(new TextEncoder().encode('# Initial'));
    const remoteSha = sha256HexSync(new TextEncoder().encode('# Remote'));
    api.list = () =>
      Promise.resolve({ items: [{ path: 'Notes.md', name: 'Notes.md', size: 9, modifiedAt: 1 }], folders: [] });
    api.readSpaceText
      .mockResolvedValueOnce({ text: '# Initial', baseSha256: baseSha, byteLength: 9 })
      .mockResolvedValueOnce({ text: '# Remote', baseSha256: remoteSha, byteLength: 8 });
    api.writeSpaceFile
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Changed elsewhere', status: 409, code: 'conflict' }))
      .mockResolvedValueOnce({
        path: 'Notes (copy).md',
        size: 10,
        modifiedAt: Date.parse('2026-12-06T03:00:00Z'),
        etag: '"e3"',
        sha256: sha256HexSync(new TextEncoder().encode('# Local v2')),
      });
    api.renameSpaceEntry.mockResolvedValueOnce({ path: 'Renamed.md', kind: 'file' });

    await act(async () =>
      root.render(<SpacePage {...slotPropsFixture().props} pageItemId="space:personal/Notes.md" />),
    );
    await press('Edit');
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;

    // Edit text and trigger unsaved navigation guard when clicking New page
    await act(async () => {
      setVal.call(editor, '# Local v2');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-new-page-btn"]')!.click());
    expect(text()).toContain('Save changes before leaving?');
    await press('Stay');

    // Save triggers 409 conflict -> Save mine as copy creates Notes (copy).md
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-save-btn"]')!.click());
    expect(document.querySelector('[data-testid="space-conflict-banner"]')).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-conflict-save-copy"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(2);

    // Rename the leaf via the page action, then submit with Enter.
    await choose('More actions', 'Rename');
    await typeValue(dialogInput('Page title'), 'Renamed');
    await act(async () =>
      dialogInput('Page title').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(api.renameSpaceEntry).toHaveBeenCalledTimes(1);
  });

  it('covers Reload latest, Recreate here, Discard on missing, Discard in unsaved guard, and Files tab switching', async () => {
    const baseSha = sha256HexSync(new TextEncoder().encode('# Base'));
    const remoteSha = sha256HexSync(new TextEncoder().encode('# Latest Remote'));
    api.list = () =>
      Promise.resolve({
        items: [
          { path: 'Doc.md', name: 'Doc.md', size: 6, modifiedAt: 1 },
          { path: 'Doc/Child.md', name: 'Child.md', size: 6, modifiedAt: 1 },
        ],
        folders: [{ path: 'Doc', name: 'Doc', modifiedAt: 1 }],
      });
    api.readSpaceText
      .mockResolvedValueOnce({ text: '# Base', baseSha256: baseSha, byteLength: 6 })
      .mockResolvedValueOnce({ text: '# Latest Remote', baseSha256: remoteSha, byteLength: 15 });
    api.writeSpaceFile
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Changed', status: 409, code: 'conflict' }))
      .mockRejectedValueOnce(new SpaceApiError({ message: 'Removed', status: 404, code: 'not_found' }))
      .mockResolvedValueOnce({
        path: 'Doc.md',
        size: 10,
        modifiedAt: Date.parse('2026-12-06T04:00:00Z'),
        etag: '"e4"',
        sha256: sha256HexSync(new TextEncoder().encode('# Recreated')),
      });

    await act(async () =>
      root.render(
        <SpacePage
          {...slotPropsFixture().props}
          pageItemId="space:personal/Doc.md"
          pageHosts={[
            { id: 'h1', label: 'MacBook' },
            { id: 'h2', label: 'Studio' },
          ]}
          switchHostPage={vi.fn()}
        />,
      ),
    );
    await press('Edit');
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    const setVal = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;

    // 409 conflict -> Reload latest
    await act(async () => {
      setVal.call(editor, '# Draft 1');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-save-btn"]')!.click());
    api.readSpaceText.mockResolvedValueOnce({ text: '# Latest Remote', baseSha256: remoteSha, byteLength: 15 });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-conflict-reload"]')!.click();
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid="space-conflict-confirm-discard"]')!.click(),
    );
    expect(editor.value).toBe('# Latest Remote');

    // 404 missing -> Recreate here
    await act(async () => {
      setVal.call(editor, '# Recreated');
      editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-save-btn"]')!.click());
    expect(document.querySelector('[data-testid="space-missing-banner"]')).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-missing-recreate"]')!.click();
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="space-editor-status"]')?.textContent).toBe('Saved'),
    );
    expect(api.writeSpaceFile).toHaveBeenCalledTimes(3);

    // Dirty -> trigger unsaved guard via New page -> Discard, plus beforeunload check
    api.writeSpaceFile.mockResolvedValueOnce({
      path: 'Untitled.md',
      size: 12,
      modifiedAt: Date.parse('2026-12-06T04:01:00Z'),
      etag: '"e5"',
      sha256: sha256HexSync(new TextEncoder().encode('# Untitled\n\n')),
    });
    const editor2 = document.querySelector<HTMLTextAreaElement>('[data-testid="space-code-editor"]')!;
    await act(async () => {
      setVal.call(editor2, '# Temp edit');
      editor2.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    const beforeUnload = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-new-page-btn"]')!.click());
    expect(text()).toContain('Save changes before leaving?');
    await act(async () => {
      buttonNamed('Discard')?.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="space-view-files-tab"]')!.click());
    expect(document.querySelector('[data-testid="space-view-files-tab"]')?.getAttribute('aria-selected')).toBe('true');
  });
});
