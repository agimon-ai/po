/// <reference lib="dom" />
// @vitest-environment jsdom
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface Row {
  onPress?: () => void;
  accessibilityLabel: string;
  trailing?: ReactNode;
}
const capture = vi.hoisted(() => ({
  rows: [] as Row[],
  fields: {} as Record<string, (value: string) => void>,
  reveal: undefined as (() => void) | undefined,
  filter: undefined as ((value: string) => void) | undefined,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('react-native', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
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
    Label: Host,
    SheetBody: Host,
    SheetDescription: Host,
    SheetFooter: Host,
    Spinner: ({ label }: { label: string }) => createElement('div', { role: 'status' }, label),
    Textarea: ({
      onChangeText,
      value,
      accessibilityLabel,
    }: {
      onChangeText: (value: string) => void;
      value: string;
      accessibilityLabel: string;
    }) => {
      capture.fields[accessibilityLabel] = onChangeText;
      return createElement('textarea', { 'aria-label': accessibilityLabel, value, readOnly: true });
    },
    Input: ({
      onChangeText,
      value,
      accessibilityLabel,
    }: {
      onChangeText: (value: string) => void;
      value: string;
      accessibilityLabel: string;
    }) => {
      capture.fields[accessibilityLabel] = onChangeText;
      if (accessibilityLabel === 'Filter prompts') capture.filter = onChangeText;
      return createElement('input', {
        'aria-label': accessibilityLabel,
        value,
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      });
    },
    fontOf: () => '',
    ShowMore: ({ label, summary, onPress }: { label: string; summary?: string; onPress: () => void }) => {
      capture.reveal = onPress;
      return createElement('div', null, summary, label);
    },
    ListRow: (props: Row) => {
      capture.rows.push(props);
      return createElement('div', null, props.accessibilityLabel, props.trailing);
    },
  };
});
const api = vi.hoisted(() => ({
  fetch: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/promptsApi.native', () => ({
  fetchSavedPrompts: api.fetch,
  saveSavedPrompt: api.save,
  deleteSavedPrompt: api.remove,
}));

import {
  PromptsInsertPanel,
  PromptsInsertView,
  type PromptsInsertViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PromptsInsertPanel.native';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

it('reveals through the last match, resets on filtering/library replacement, and preserves full insertion text', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const prompts = Array.from({ length: 80 }, (_, index) => ({
    name: `prompt-${index}`,
    description: `Description ${index}`,
    text: `Full prompt body ${index}\nhttps://example.com`,
  }));
  const onPick = vi.fn();
  const render = async (library = prompts) => {
    capture.rows = [];
    await act(async () =>
      root.render(
        <PromptsInsertView
          prompts={library}
          loading={false}
          loadError=""
          sessionId="session"
          onReload={async () => undefined}
          onPick={onPick}
        />,
      ),
    );
  };
  const change = async (callback: () => void) => {
    capture.rows = [];
    await act(async () => callback());
  };
  try {
    await render();
    expect(capture.rows).toHaveLength(3);
    expect(container.textContent).toContain('Showing 3 of 80 matches');
    await change(capture.reveal!);
    expect(capture.rows).toHaveLength(6);
    while (capture.rows.length < prompts.length) await change(capture.reveal!);
    expect(capture.rows).toHaveLength(80);
    expect(container.textContent).not.toContain('Show more');
    capture.rows[79]!.onPress!();
    expect(onPick).toHaveBeenCalledWith(prompts[79]!.text);
    await change(() => capture.filter!('prompt-7'));
    expect(capture.rows).toHaveLength(3);
    expect(container.textContent).toContain('Showing 3 of 11 matches');
    await change(() => capture.filter!('missing'));
    expect(container.textContent).toContain('Nothing matches that filter');
    await change(() => capture.filter!(''));
    await change(capture.reveal!);
    expect(capture.rows).toHaveLength(6);
    await render([...prompts]);
    expect(capture.rows).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
  }
});

const prompt = { name: 'review', description: 'Review changes', text: 'Full text\nwith details' };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let props: PromptsInsertViewProps;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  api.save.mockResolvedValue(undefined);
  api.remove.mockResolvedValue(undefined);
  capture.rows = [];
  capture.fields = {};
  container = document.createElement('div');
  root = createRoot(container);
  props = {
    prompts: [prompt],
    loading: false,
    loadError: '',
    sessionId: 'session',
    onReload: vi.fn(async () => undefined),
    onPick: vi.fn(),
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
});

async function renderView(overrides: Partial<PromptsInsertViewProps> = {}) {
  props = { ...props, ...overrides };
  capture.rows = [];
  await act(async () => root.render(<PromptsInsertView {...props} />));
}
function button(label: string) {
  const found = Array.from(container.querySelectorAll('button')).find(
    (node) => (node.getAttribute('aria-label') ?? node.textContent) === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
async function press(label: string) {
  await act(async () => button(label).click());
}
async function field(label: string, value: string) {
  await act(async () => capture.fields[label]!(value));
}

it('distinguishes loading, empty, load failure and no matches, and retries without inserting', async () => {
  await renderView({ prompts: [], loading: true });
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading prompts…');
  expect(container.textContent).not.toContain('No saved prompts yet');
  await renderView({ loading: false });
  expect(container.textContent).toContain('No saved prompts yet');
  expect(container.textContent).toContain('Build your reusable library');
  await renderView({ prompts: [prompt], loadError: 'offline' });
  expect(container.textContent).toContain('Your prompts could not be loaded. offline');
  expect(capture.rows).toHaveLength(0);
  await press('Retry');
  expect(props.onReload).toHaveBeenCalledOnce();
  await renderView({ loadError: '', loading: true });
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(capture.rows).toHaveLength(1);
  expect(container.textContent).toContain('1 saved');
  await field('Filter prompts', '  CHANGES  ');
  expect(capture.rows.at(-1)?.accessibilityLabel).toBe('Insert /review');
  await field('Filter prompts', 'Full text');
  expect(container.textContent).toContain('Nothing matches that filter');
  expect(props.onPick).not.toHaveBeenCalled();
});

it('creates a prompt only after valid name and text, disables actions while saving and reloads on success', async () => {
  let finish!: (value: undefined) => void;
  api.save.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await renderView();
  await press('New prompt');
  expect(container.textContent).toContain('Save a message you send often');
  expect(button('Save prompt').disabled).toBe(true);
  await field('Prompt name', '  new-prompt  ');
  expect(button('Save prompt').disabled).toBe(true);
  await field('Prompt text', '  Full body\nunchanged  ');
  await press('Save prompt');
  expect(api.save).toHaveBeenCalledWith('new-prompt', '  Full body\nunchanged  ', 'session');
  expect(button('Saving…').disabled).toBe(true);
  expect(button('Cancel').disabled).toBe(true);
  expect(props.onReload).not.toHaveBeenCalled();
  await act(async () => finish(undefined));
  expect(props.onReload).toHaveBeenCalledOnce();
  expect(api.remove).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Choose a prompt');
  expect(props.onPick).not.toHaveBeenCalled();
});

it('cancels new drafts and edits, preserves original text, and renames by saving before removing', async () => {
  await renderView();
  await press('New prompt');
  await field('Prompt name', 'discard');
  await press('Cancel');
  await press('Edit /review');
  expect(container.querySelector('textarea')?.value).toBe(prompt.text);
  expect(container.querySelector('input')?.value).toBe('review');
  await press('Cancel');
  expect(api.save).not.toHaveBeenCalled();
  await press('Edit /review');
  await field('Prompt name', 'renamed');
  await press('Save changes');
  expect(api.save).toHaveBeenCalledWith('renamed', prompt.text, 'session');
  expect(api.remove).toHaveBeenCalledWith('review', 'session');
  expect(api.save.mock.invocationCallOrder[0]).toBeLessThan(api.remove.mock.invocationCallOrder[0]!);
  expect(props.onReload).toHaveBeenCalledOnce();
});

it('retains a failed draft for retry and never removes the original after a failed save', async () => {
  api.save.mockResolvedValueOnce({ error: 'disk full' });
  await renderView();
  await press('Edit /review');
  await field('Prompt name', 'renamed');
  await press('Save changes');
  expect(container.textContent).toContain('disk full');
  expect(container.querySelector('input')?.value).toBe('renamed');
  expect(button('Save changes').disabled).toBe(false);
  expect(api.remove).not.toHaveBeenCalled();
  expect(props.onReload).not.toHaveBeenCalled();
  await press('Save changes');
  expect(props.onReload).toHaveBeenCalledOnce();
});

it('requires explicit replacement, supports going back, and retains the draft through a failed replacement', async () => {
  await renderView();
  await press('New prompt');
  await field('Prompt name', ' review ');
  await field('Prompt text', 'Replacement\nfull text');
  await press('Save prompt');
  expect(container.textContent).toContain('/review already exists');
  expect(api.save).not.toHaveBeenCalled();
  await press('Go back');
  expect(container.querySelector('textarea')?.value).toBe('Replacement\nfull text');
  await press('Save prompt');
  api.save.mockResolvedValueOnce({ error: 'read-only' });
  await press('Replace prompt');
  expect(container.textContent).toContain('read-only');
  expect(button('Replace prompt').disabled).toBe(false);
  expect(props.onReload).not.toHaveBeenCalled();
  await press('Replace prompt');
  expect(api.save).toHaveBeenLastCalledWith('review', 'Replacement\nfull text', 'session');
  expect(api.remove).not.toHaveBeenCalled();
  expect(props.onReload).toHaveBeenCalledOnce();
});

it('confirms removal, allows cancellation, and retries a failure without losing the library', async () => {
  await renderView();
  await press('Remove /review');
  expect(container.textContent).toContain('Remove /review? This cannot be undone.');
  await press('Cancel');
  expect(api.remove).not.toHaveBeenCalled();
  await press('Remove /review');
  api.remove.mockResolvedValueOnce({ error: 'permission denied' });
  await press('Remove prompt');
  expect(container.textContent).toContain('permission denied');
  expect(button('Remove prompt').disabled).toBe(false);
  expect(props.onReload).not.toHaveBeenCalled();
  await press('Remove prompt');
  expect(api.remove).toHaveBeenLastCalledWith('review', 'session');
  expect(props.onReload).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Choose a prompt');
});

it('loads the session library, retries a failed load, and inserts through the host without sending', async () => {
  const host = slotPropsFixture().props;
  const appendComposerDraft = vi.fn();
  const sendSessionFrame = vi.fn();
  let finish!: (result: { error: string }) => void;
  api.fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () =>
    root.render(
      <PromptsInsertPanel
        {...host}
        sessionId="session"
        appendComposerDraft={appendComposerDraft}
        sendSessionFrame={sendSessionFrame}
      />,
    ),
  );
  expect(container.textContent).toContain('Loading prompts…');
  expect(api.fetch).toHaveBeenCalledWith(expect.any(AbortSignal), 'session');
  await act(async () => finish({ error: 'offline' }));
  expect(container.textContent).toContain('Your prompts could not be loaded. offline');
  api.fetch.mockResolvedValueOnce({ prompts: [prompt] });
  await press('Retry');
  expect(container.textContent).not.toContain('offline');
  expect(capture.rows.at(-1)?.accessibilityLabel).toBe('Insert /review');
  await act(async () => capture.rows.at(-1)!.onPress!());
  expect(appendComposerDraft).toHaveBeenCalledWith(prompt.text);
  expect(sendSessionFrame).not.toHaveBeenCalled();
  expect(api.fetch).toHaveBeenLastCalledWith(undefined, 'session');
});

it('aborts obsolete session loads and ignores their late results', async () => {
  const host = slotPropsFixture().props;
  let finishOld!: (result: { prompts: (typeof prompt)[] }) => void;
  api.fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOld = resolve;
    }),
  );
  await act(async () => root.render(<PromptsInsertPanel {...host} sessionId="old" />));
  const oldSignal = api.fetch.mock.calls[0]![0] as AbortSignal;
  api.fetch.mockResolvedValueOnce({ prompts: [{ ...prompt, name: 'current' }] });
  await act(async () => root.render(<PromptsInsertPanel {...host} sessionId="current" />));
  expect(oldSignal.aborted).toBe(true);
  await act(async () => finishOld({ prompts: [prompt] }));
  expect(container.textContent).toContain('Insert /current');
  expect(container.textContent).not.toContain('Insert /review');
  const currentSignal = api.fetch.mock.calls[1]![0] as AbortSignal;
  await act(async () => root.unmount());
  expect(currentSignal.aborted).toBe(true);
});

it('updates native prompt chrome on locale changes without translating or rewriting prompt content', async () => {
  const unregister = registerLocaleCatalog('zh-CN', {
    'prompts.ui.filterPrompts': '筛选提示词',
    'prompts.ui.insert': '插入 /{name}',
    'prompts.ui.edit': '编辑 /{name}',
    'prompts.ui.promptText': '提示词内容',
  });
  try {
    await renderView();
    await act(async () => setLocale('zh-CN'));
    expect(container.textContent).toContain('插入 /review');
    await act(async () => capture.rows.at(-1)!.onPress!());
    expect(props.onPick).toHaveBeenCalledWith(prompt.text);
    await press('编辑 /review');
    expect(container.querySelector('textarea')?.value).toBe(prompt.text);
    await field('提示词内容', 'Untranslated user draft\nAPI_KEY=literal');
    await press('Save changes');
    expect(api.save).toHaveBeenLastCalledWith('review', 'Untranslated user draft\nAPI_KEY=literal', 'session');
  } finally {
    await act(async () => {
      resetLocaleForTests();
      unregister();
    });
  }
});
