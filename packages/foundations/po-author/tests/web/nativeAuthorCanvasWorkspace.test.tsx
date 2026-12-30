// @vitest-environment jsdom
import type { AnnotationSurface, Textarea } from '@agimon-ai/po-native-components';
import {
  act,
  createElement,
  createContext,
  useContext,
  isValidElement,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { ViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AuthorVoiceGrid } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorVoiceGrid.native';

const native = vi.hoisted(() => ({
  yielded: false,
  grid: undefined as ComponentProps<typeof AuthorVoiceGrid> | undefined,
  dismissTools: undefined as (() => void) | undefined,
  closeTools: undefined as (() => void) | undefined,
  surface: undefined as ComponentProps<typeof AnnotationSurface> | undefined,
  editor: undefined as ComponentProps<typeof Textarea> | undefined,
  dismiss: undefined as (() => void) | undefined,
  close: undefined as (() => void) | undefined,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorVoiceGrid.native', () => ({
  AuthorVoiceGrid: (props: ComponentProps<typeof AuthorVoiceGrid>) => {
    native.grid = props;
    useLayoutEffect(
      () => () => {
        native.grid = undefined;
      },
      [],
    );
    return createElement(
      'div',
      { 'data-testid': 'grid' },
      props.renderContent ? props.renderContent(createElement('span', null, 'Measured document')) : props.children,
    );
  },
}));
vi.mock('react-native', () => ({
  View: ({ children, onLayout }: ViewProps) => {
    useLayoutEffect(() => {
      onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 200 } } } as Parameters<
        NonNullable<ViewProps['onLayout']>
      >[0]);
    }, [onLayout === undefined]);
    return createElement('div', null, children);
  },
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Image: ({ source }: { source: { uri: string } }) => createElement('img', { src: source.uri, alt: 'Original image' }),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Pressable: ({
    children,
    accessibilityRole,
    accessibilityLabel,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    onPress?: (event: unknown) => void;
  }) => createElement('div', { role: accessibilityRole, 'aria-label': accessibilityLabel, onClick: onPress }, children),
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
  useUnistyles: () => ({ theme: { spacing: (n: number) => n * 4 } }),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const content = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const menu = createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  const radio = createContext('');
  return {
    AnnotationSurface: (props: ComponentProps<typeof AnnotationSurface>) => {
      native.surface = props;
      return createElement('div', { 'data-testid': 'surface' }, props.children);
    },
    Button: ({
      children,
      accessibilityLabel,
      accessibilityState,
      disabled,
      loading,
      onPress,
    }: {
      children?: ReactNode;
      accessibilityLabel?: string;
      accessibilityState?: { selected?: boolean };
      disabled?: boolean;
      loading?: boolean;
      onPress?: () => void;
    }) =>
      createElement(
        'button',
        {
          'aria-label': accessibilityLabel,
          'aria-pressed': accessibilityState?.selected,
          disabled: disabled || loading,
          onClick: onPress,
        },
        children,
      ),
    Textarea: (input: ComponentProps<typeof Textarea>) => {
      native.editor = input;
      return createElement('textarea', {
        ref: input.ref as unknown as Ref<HTMLTextAreaElement>,
        'aria-label': input.accessibilityLabel,
        value: input.value,
        disabled: input.disabled,
        onChange: () => undefined,
        onInput: (event: { currentTarget: HTMLTextAreaElement }) => input.onChangeText?.(event.currentTarget.value),
      });
    },
    Sheet: ({
      open,
      children,
      onOpenChange,
    }: {
      open: boolean;
      children?: ReactNode;
      onOpenChange?: (open: boolean) => void;
    }) => {
      const content = isValidElement<{ onDismiss?: () => void; children?: ReactNode }>(children)
        ? children.props
        : undefined;
      const header = [content?.children].flat()[0];
      if (isValidElement<{ closeLabel?: string }>(header) && header.props.closeLabel === 'Close more tools') {
        native.dismissTools = content?.onDismiss;
        native.closeTools = () => onOpenChange?.(false);
      } else {
        native.dismiss = content?.onDismiss;
        native.close = () => onOpenChange?.(false);
      }
      return open ? createElement('section', { 'aria-label': 'Review' }, children) : null;
    },
    SheetContent: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) =>
      createElement('div', null, children, footer),
    SheetBody: content,
    SheetHeader: content,
    SheetTitle: content,
    SheetDescription: content,
    Badge: content,
    DropdownMenu: ({
      children,
      defaultOpen = false,
      onOpenChange,
    }: {
      children?: ReactNode;
      defaultOpen?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => {
      const [open, setOpen] = useState(defaultOpen);
      return createElement(
        menu.Provider,
        {
          value: {
            open,
            setOpen: (next: boolean) => {
              onOpenChange?.(next);
              setOpen(next);
            },
          },
        },
        children,
      );
    },
    DropdownMenuTrigger: ({
      children,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) => {
      const state = useContext(menu);
      return createElement(
        'button',
        { 'aria-label': accessibilityLabel, 'aria-expanded': state.open, disabled, onClick: () => state.setOpen(true) },
        children,
      );
    },
    DropdownMenuContent: ({ children, onDismiss }: { children?: ReactNode; onDismiss?: () => void }) => {
      native.dismissTools = onDismiss;
      return useContext(menu).open ? createElement('div', { role: 'menu' }, children) : null;
    },
    DropdownMenuLabel: content,
    DropdownMenuRadioGroup: ({ value, children }: { value: string; children?: ReactNode }) =>
      createElement(radio.Provider, { value }, children),
    DropdownMenuRadioItem: ({
      value,
      children,
      onSelect,
      disabled,
    }: {
      value: string;
      children?: ReactNode;
      onSelect?: () => void;
      disabled?: boolean;
    }) => {
      const state = useContext(menu);
      const selected = useContext(radio) === value;
      const label = value === 'rectangle' ? 'Box' : value.charAt(0).toUpperCase() + value.slice(1);
      return createElement(
        'button',
        {
          role: 'radio',
          'aria-label': `${label} tool`,
          'aria-pressed': selected,
          disabled,
          onClick: () => {
            onSelect?.();
            state.setOpen(false);
          },
        },
        children,
      );
    },
    Markdown: ({ text }: { text: string }) => createElement('div', null, text),
    SectionLabel: content,
    SegmentedControl: ({
      options,
      accessibilityLabel,
      onValueChange,
    }: {
      options: { value: string; label: string }[];
      accessibilityLabel?: string;
      onValueChange: (value: string) => void;
    }) =>
      createElement(
        'div',
        null,
        options.map((option) =>
          createElement(
            'button',
            {
              key: option.value,
              'aria-label': `${accessibilityLabel} ${option.label}`,
              onClick: () => onValueChange(option.value),
            },
            option.label,
          ),
        ),
      ),
    ...Object.fromEntries(
      [
        'Trash',
        'Hand',
        'Pin',
        'Box',
        'Edit',
        'ArrowUpRight',
        'Highlighter',
        'Eraser',
        'Kebab',
        'Undo',
        'Redo',
        'Minus',
        'Plus',
        'Fit',
        'Check',
        'Message',
      ].map((name) => [`${name}Icon`, () => null]),
    ),
    fontOf: () => 'sans',
    sheetsYielded: () => native.yielded,
    selectionTick: vi.fn(),
  };
});

import { AuthorCanvasWorkspace } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorCanvasWorkspace.native';
import {
  AuthorDocumentView,
  type AuthorNote,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentView.native';
import { authorMarkdownFormat } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownText';

type Props = ComponentProps<typeof AuthorCanvasWorkspace>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let props: Props;
const note = (id = 'n1', text = 'Change this'): AuthorNote => ({ id, x: 0.25, y: 0.75, text, sourceSha256: 'current' });
const surface = () => native.surface!;
async function render(next: Partial<Props> = {}) {
  props = { ...props, ...next };
  await act(async () => root.render(createElement(AuthorCanvasWorkspace, props)));
}
function button(label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
async function press(label: string) {
  const shown = [...container.querySelectorAll('button')].some((item) => item.getAttribute('aria-label') === label);
  if (label.endsWith(' tool') && !shown) {
    const more = container.querySelector<HTMLButtonElement>('button[aria-label^="More tools"]')!;
    await act(async () => more.click());
  }
  await act(async () => button(label).click());
}
async function explain(label: string, text: string) {
  const input = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  expect(input).not.toBeNull();
  await act(async () => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.surface = undefined;
  native.grid = undefined;
  native.yielded = false;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  props = {
    name: 'drawing.png',
    body: { kind: 'image', uri: 'file:///original.png', aspectRatio: 2 },
    notes: [],
    status: { state: 'idle' },
    sourceSha256: 'current',
    onAddMark: vi.fn(),
    onPlace: vi.fn(),
    onSelect: vi.fn(),
    onDelete: vi.fn(),
    onRemoveNotes: vi.fn(),
    onNoteChange: vi.fn(),
    onDraftChange: vi.fn(),
    onDraftSave: vi.fn(),
    onDraftCancel: vi.fn(),
    onSend: vi.fn(),
    onViewportChange: vi.fn(),
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('keeps common tools on the bar, opens More on demand, and guards a read-only or sending canvas', async () => {
  await render({ onAddMark: undefined });
  expect(container.querySelector('section')).toBeNull();
  expect(button('Move tool').disabled).toBe(false);
  expect(button('Move tool').getAttribute('aria-pressed')).toBe('true');
  for (const label of ['Pin', 'Box', 'Draw']) expect(button(`${label} tool`).disabled).toBe(true);
  await press('More tools');
  for (const label of ['Arrow', 'Highlight', 'Erase']) expect(button(`${label} tool`).disabled).toBe(true);
  await render({ status: { state: 'sending' } });
  expect(button('More tools').disabled).toBe(true);
  for (const label of ['Move', 'Pin', 'Box', 'Draw', 'Arrow', 'Highlight', 'Erase'])
    expect(button(`${label} tool`).disabled, label).toBe(true);
  await act(async () => native.closeTools?.());
  await render({ status: { state: 'idle' }, onAddMark: vi.fn() });
  await press('Draw tool');
  expect(button('Draw tool').getAttribute('aria-pressed')).toBe('true');
  await press('Erase tool');
  expect(container.querySelector('section')).toBeNull();
  expect(button('More tools, Erase selected').getAttribute('aria-pressed')).toBe('true');
  expect(button('Draw tool').getAttribute('aria-pressed')).toBe('false');
  await press('Move tool');
  expect(surface().navigation).toBe(true);
});

it('clears every mark only after a second tap', async () => {
  const onClearMarks = vi.fn();
  await render({ notes: [note(), note('n2')], onClearMarks });
  await press('More tools');
  await press('Clear all marks');
  expect(onClearMarks).not.toHaveBeenCalled();
  await press('Confirm clearing 2 marks');
  expect(onClearMarks).toHaveBeenCalledOnce();
  expect(container.querySelector('section')).toBeNull();
  await render({ notes: [] });
  await press('More tools');
  expect(button('Clear all marks').disabled).toBe(true);
});

it('places points only with Pin, never Move or the other tools', async () => {
  await render();
  expect(surface().navigation).toBe(true);
  expect(surface().onPlace).toBeUndefined();
  expect(surface().onDraw).toBeUndefined();
  await act(async () => surface().onPlace?.({ x: 0.1, y: 0.2 }));
  expect(props.onAddMark).not.toHaveBeenCalled();
  await press('Pin tool');
  expect(button('Pin tool').getAttribute('aria-pressed')).toBe('true');
  expect(surface().navigation).toBe(false);
  await act(async () => {
    surface().onPlace?.({ x: 0.3, y: 0.4 });
    surface().onPlace?.({ x: 0.5, y: 0.6 });
  });
  expect(props.onAddMark).toHaveBeenNthCalledWith(1, { x: 0.3, y: 0.4, text: '' });
  expect(props.onAddMark).toHaveBeenNthCalledWith(2, { x: 0.5, y: 0.6, text: '' });
  await render({ notes: [note('n1', ''), note('n2', '')] });
  expect(surface().marks).toHaveLength(2);
  expect(surface().marks[0]).toMatchObject({ description: 'Needs an explanation' });
  for (const tool of ['Move', 'Box', 'Arrow', 'Draw', 'Highlight', 'Erase', 'Move']) {
    await press(`${tool} tool`);
    expect(surface().onPlace, tool).toBeUndefined();
    await act(async () => surface().onPlace?.({ x: 0.1, y: 0.2 }));
  }
  expect(props.onAddMark).toHaveBeenCalledTimes(2);
  expect(container.querySelector('section')).toBeNull();
  expect(container.querySelector('textarea')).toBeNull();
  expect(props.onPlace).not.toHaveBeenCalled();
  expect(props.onDraftChange).not.toHaveBeenCalled();
  expect(props.onDraftSave).not.toHaveBeenCalled();
});

it('routes Box, Arrow, Draw and Highlight gestures into their mark strokes', async () => {
  await render();
  const points = [
    { x: 0.25, y: 0.25 },
    { x: 0.75, y: 0.25 },
  ];
  await press('Box tool');
  expect(surface().onPlace).toBeUndefined();
  await act(async () =>
    surface().onDraw?.([
      { x: 0.75, y: 0.75 },
      { x: 0.25, y: 0.25 },
    ]),
  );
  expect(props.onAddMark).toHaveBeenLastCalledWith({
    x: 0.25,
    y: 0.25,
    text: '',
    points: [
      { x: 0.25, y: 0.25 },
      { x: 0.75, y: 0.25 },
      { x: 0.75, y: 0.75 },
      { x: 0.25, y: 0.75 },
      { x: 0.25, y: 0.25 },
    ],
  });
  await press('Arrow tool');
  await act(async () => surface().onDraw?.(points));
  expect(props.onAddMark).toHaveBeenLastCalledWith({
    x: 0.75,
    y: 0.25,
    text: '',
    points: [points[0], points[1], { x: 0.73, y: 0.274 }, points[1], { x: 0.73, y: 0.226 }],
  });
  await press('Draw tool');
  await act(async () => surface().onDraw?.(points));
  expect(props.onAddMark).toHaveBeenLastCalledWith({ ...points[1], text: '', points });
  await press('Highlight tool');
  expect(surface().drawingHighlight).toBe(true);
  await act(async () => surface().onDraw?.(points));
  expect(props.onAddMark).toHaveBeenLastCalledWith({ ...points[1], text: '', points, highlight: true });
  await press('Move tool');
  expect(surface().drawingHighlight).toBe(false);
  expect(surface().onDraw).toBeUndefined();
  expect(surface().navigation).toBe(true);
});

it('erases a numbered note, not image pixels, and does not open review', async () => {
  await render({ notes: [note()] });
  await press('Erase tool');
  expect(surface().onDraw).toBeUndefined();
  expect(surface().onPlace).toBeUndefined();
  await act(async () => surface().onSelectMark?.('n1'));
  expect(props.onDelete).toHaveBeenCalledExactlyOnceWith('n1');
  expect(props.onAddMark).not.toHaveBeenCalled();
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(container.querySelector('section')).toBeNull();
  expect(container.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
});

it('opens explanations only in review and gates sending until saved text is nonblank', async () => {
  await render({ notes: [note('n1', '  ')] });
  await press('Review & send');
  expect(button('Send 1 note').disabled).toBe(true);
  expect(container.textContent).toContain('Add an explanation to each mark before sending.');
  await explain('Mark 1 explanation', 'Make this larger');
  expect(props.onNoteChange).toHaveBeenCalledExactlyOnceWith('n1', 'Make this larger');
  await render({ notes: [note('n1', 'Make this larger')] });
  await press('Send 1 note');
  expect(props.onSend).toHaveBeenCalledOnce();
  await press('Keep marking');
  expect(container.querySelector('textarea')).toBeNull();
});

it('gates delivery and visible marks by source version without losing earlier notes', async () => {
  await render({
    notes: [
      { ...note(), sourceSha256: 'earlier' },
      { ...note('legacy'), sourceSha256: undefined },
    ],
  });
  expect(surface().marks.map((mark) => mark.id)).toEqual(['legacy']);
  expect(surface().marks[0]?.label).toBe('2');
  await press('Review & send');
  expect(container.textContent).toContain('Earlier image version');
  expect(container.textContent).toContain('Some marks are on an earlier version of this image');
  await press('Send 2 notes');
  expect(props.onSend).not.toHaveBeenCalled();
  await press('Remove earlier-version marks');
  expect(props.onRemoveNotes).toHaveBeenCalledExactlyOnceWith(['n1']);
  await render({ sourceSha256: 'earlier' });
  expect(surface().marks).toHaveLength(2);
  expect(button('Send 2 notes').disabled).toBe(false);
});

it('applies explanation and version gates to the first 16 notes only', async () => {
  const batch = Array.from({ length: 16 }, (_, index) => note(`n${index}`));
  await render({ notes: [...batch, { ...note('later', ''), sourceSha256: 'earlier' }] });
  await press('Review & send');
  expect(container.textContent).toContain('Sends the first 16 notes. The rest stay here for the next batch.');
  await press('Send 16 notes');
  expect(props.onSend).toHaveBeenCalledTimes(1);
  await render({ notes: [{ ...batch[0]!, text: '' }, ...batch.slice(1), note('later')] });
  expect(button('Send 16 notes').disabled).toBe(true);
  await render({ notes: [{ ...batch[0]!, sourceSha256: 'earlier' }, ...batch.slice(1), note('later')] });
  expect(button('Send 16 notes').disabled).toBe(true);
});

it.each([0.2, 4])('lets a zoomed image overflow its fitted bounds (aspect ratio %s)', async (aspectRatio) => {
  await render({ body: { kind: 'image', uri: 'file:///original.png', aspectRatio } });
  const width = Math.min(400, 200 * aspectRatio);
  const height = width / aspectRatio;
  await act(async () => surface().onViewportChange?.({ width, height, zoom: 1, originX: 0, originY: 0 }));
  await press('Zoom in');
  expect(surface().style).toEqual({ overflow: 'visible' });
  expect(surface().viewport).toMatchObject({ zoom: 1.5, originX: -width / 4, originY: -height / 4 });
  const image = surface().children;
  expect(isValidElement(image)).toBe(true);
  if (isValidElement<{ style: { width: number; height: number } }>(image))
    expect(image.props.style).toEqual({ width, height });
  await press('Fit');
  expect(surface().viewport).toMatchObject({ zoom: 1, originX: 0, originY: 0 });
});

it('publishes surface navigation, clamps zoom controls, fits, and focuses a reviewed mark', async () => {
  await render({ notes: [note()] });
  const viewport = { width: 400, height: 200, zoom: 1, originX: 0, originY: 0 };
  await act(async () => surface().onViewportChange?.(viewport));
  expect(props.onViewportChange).toHaveBeenCalledExactlyOnceWith(viewport);
  expect(button('Zoom out').disabled).toBe(true);
  await press('Zoom in');
  expect(surface().viewport).toMatchObject({ zoom: 1.5, originX: -100, originY: -50 });
  await press('Zoom out');
  expect(surface().viewport).toMatchObject({ zoom: 1, originX: 0, originY: 0 });
  for (let i = 0; i < 4; i++) await press('Zoom in');
  expect(surface().viewport?.zoom).toBe(4);
  expect(button('Zoom in').disabled).toBe(true);
  await press('Fit');
  expect(surface().viewport).toEqual(viewport);
  await act(async () => surface().onSelectMark?.('n1'));
  expect(props.onSelect).toHaveBeenLastCalledWith('n1');
  expect(surface().viewport).toMatchObject({ zoom: 2, originX: 0, originY: -200 });
  expect(container.querySelector('textarea')?.getAttribute('aria-label')).toBe('Mark 1 explanation');
  await press('Fit');
  await press('Find mark 1');
  expect(surface().viewport?.zoom).toBe(2);
});

it('fits the entire image before invoking the capture/send callback once', async () => {
  await render({
    notes: [note()],
    onSend: vi.fn(() => {
      expect(surface().viewport).toMatchObject({ zoom: 1, originX: 0, originY: 0 });
    }),
  });
  await act(async () =>
    surface().onViewportChange?.({ width: 400, height: 200, zoom: 3, originX: -200, originY: -100 }),
  );
  await press('Review & send');
  await press('Send 1 note');
  expect(props.onSend).toHaveBeenCalledOnce();
  expect(surface().viewport).toMatchObject({ zoom: 1, originX: 0, originY: 0 });
  await render({ status: { state: 'sending' } });
  expect(surface().zoomable).toBe(false);
  expect(props.onSend).toHaveBeenCalledOnce();
});

it('recovers unfinished notes in review and blocks delivery until the draft is resolved', async () => {
  await render({
    notes: [note()],
    draft: { x: 0.5, y: 0.5, text: '' },
    storageMessage: 'Recovered notes from this device',
  });
  expect(container.textContent).toContain('Recovered notes from this device');
  expect(surface().marks.at(-1)).toMatchObject({ id: 'draft', description: 'Unfinished note' });
  expect(button('Send 1 note').disabled).toBe(true);
  expect(button('Keep note').disabled).toBe(true);
  await explain('Unfinished note explanation', 'Recovered explanation');
  expect(props.onDraftChange).toHaveBeenCalledWith('Recovered explanation');
  await render({ draft: { x: 0.5, y: 0.5, text: 'Recovered explanation' } });
  await press('Keep note');
  expect(props.onDraftSave).toHaveBeenCalledOnce();
  await press('Discard draft');
  expect(props.onDraftCancel).toHaveBeenCalledOnce();
  await render({ draft: undefined });
  expect(button('Send 1 note').disabled).toBe(false);
});

it('keeps notes and retry available after failure, locks interactions while sending, and reports success', async () => {
  await render({
    notes: [note()],
    selectedId: 'n1',
    status: { state: 'failed', message: 'Offline' },
    ownedElsewhere: true,
  });
  expect(container.textContent).toContain("Couldn't send: Offline Your notes are still here.");
  expect(container.textContent).toContain('Also open on another device');
  expect(surface().marks).toHaveLength(1);
  await press('Try again');
  expect(props.onSend).toHaveBeenCalledOnce();
  await render({ status: { state: 'sending' } });
  expect(surface().navigation).toBe(false);
  expect(surface().onPlace).toBeUndefined();
  expect(surface().onDraw).toBeUndefined();
  expect(surface().onSelectMark).toBeUndefined();
  for (const label of [
    'Move tool',
    'More tools',
    'Undo',
    'Fit',
    'Zoom in',
    'Keep marking',
    'Find mark 1',
    'Send 1 note',
  ]) {
    expect(button(label).disabled, label).toBe(true);
  }
  expect(container.querySelector('textarea')?.disabled).toBe(true);
  await render({ status: { state: 'sent' } });
  expect(container.textContent).toContain('Sent to the agent. You can keep marking.');
  expect(surface().navigation).toBe(true);
  expect(surface().onPlace).toBeUndefined();
  await press('Pin tool');
  expect(surface().onPlace).toBeTypeOf('function');
  expect(surface().marks).toHaveLength(1);
  await render({ notes: [], status: { state: 'sent' } });
  expect(button('Done').disabled).toBe(false);
  expect(container.textContent).not.toContain('Send 0 notes');
});

it.each([
  'bold',
  'heading',
  'link',
  'list',
  'cancel',
  'yielded',
  'stale',
  'saving',
  'mid-save',
  'unavailable',
  'plain',
  'no-dismiss',
] as const)('preserves native editor selection through formatting %s', async (mode) => {
  const changed = vi.fn();
  let replaceText: (text: string) => void = () => undefined;
  let changeSaving: (saving: boolean) => void = () => undefined;
  function Editor() {
    const [text, setText] = useState('abc def');
    const [saving, setSaving] = useState(mode === 'saving');
    replaceText = setText;
    changeSaving = setSaving;
    return createElement(AuthorDocumentView, {
      name: mode === 'plain' ? 'notes.txt' : 'notes.md',
      body: { kind: 'text', text },
      notes: [],
      status: { state: 'idle' },
      edit: { text, saving },
      onEditChange:
        mode === 'unavailable'
          ? undefined
          : (value) => {
              changed(value);
              setText(value);
            },
    });
  }
  await act(async () => root.render(createElement(Editor)));
  if (mode === 'plain') {
    expect([...container.querySelectorAll('button')].some((item) => item.textContent === 'Formatting')).toBe(false);
    expect(container.querySelector('textarea')?.value).toBe('abc def');
    return;
  }
  if (mode === 'saving' || mode === 'unavailable') {
    expect(button('Formatting').disabled).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    return;
  }
  const select = (start: number, end: number) =>
    native.editor!.onSelectionChange!({ nativeEvent: { selection: { start, end } } } as Parameters<
      NonNullable<ComponentProps<typeof Textarea>['onSelectionChange']>
    >[0]);
  await act(async () => select(4, 7));
  await press('Formatting');
  await act(async () => select(0, 0));
  if (mode === 'mid-save') {
    await act(async () => changeSaving(true));
    await act(async () => native.dismiss?.());
    expect(button('Formatting').disabled).toBe(true);
    expect(container.querySelector('section')).toBeNull();
    expect(changed).not.toHaveBeenCalled();
    return;
  }
  if (mode === 'stale') await act(async () => replaceText('rewritten elsewhere'));
  if (mode === 'yielded') native.yielded = true;
  if (mode === 'cancel' || mode === 'yielded') await act(async () => native.close?.());
  else
    await press(
      mode === 'stale' || mode === 'no-dismiss'
        ? 'Bold'
        : { bold: 'Bold', heading: 'Heading', link: 'Link', list: 'List' }[mode],
    );
  await act(async () => select(0, 0));
  if (mode === 'no-dismiss') {
    await act(async () => select(1, 2));
    expect(native.editor?.selection).toEqual({ start: 1, end: 2 });
    expect(changed).toHaveBeenCalledExactlyOnceWith('abc **def**');
    return;
  }
  await act(async () => native.dismiss?.());
  if (mode === 'cancel' || mode === 'yielded' || mode === 'stale') {
    expect(changed).not.toHaveBeenCalled();
    if (mode === 'stale')
      expect(container.textContent).toContain('Text changed while formatting was open. Select it again.');
    else expect(native.editor?.selection).toEqual({ start: 4, end: 7 });
  } else {
    const edit = authorMarkdownFormat('abc def', 4, 7, mode);
    expect(changed).toHaveBeenCalledExactlyOnceWith(
      'abc def'.slice(0, edit.from) + edit.insert + 'abc def'.slice(edit.to),
    );
    expect(native.editor?.selection).toEqual({ start: edit.select.from, end: edit.select.to });
  }
  if (mode === 'yielded') expect(document.activeElement).not.toBe(container.querySelector('textarea'));
  else if (mode !== 'stale') expect(document.activeElement).toBe(container.querySelector('textarea'));
});

it('keeps native Markdown reading and source-note selection separate from formatting', async () => {
  const onSelectText = vi.fn();
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, {
        name: 'notes.md',
        body: { kind: 'text', text: 'abc def' },
        notes: [],
        status: { state: 'idle' },
        onSelectText,
      }),
    ),
  );
  expect(container.textContent).toContain('abc def');
  expect([...container.querySelectorAll('button')].some((item) => item.textContent === 'Formatting')).toBe(false);
  await press('Document view Source');
  expect(button('Note on selected text').disabled).toBe(true);
  await act(async () =>
    native.editor!.onSelectionChange!({ nativeEvent: { selection: { start: 4, end: 7 } } } as Parameters<
      NonNullable<ComponentProps<typeof Textarea>['onSelectionChange']>
    >[0]),
  );
  await press('Note on selected text');
  expect(onSelectText).toHaveBeenCalledExactlyOnceWith({ startOffset: 4, endOffset: 7 });
  await press('Document view Read');
  expect(container.querySelector('textarea')).toBeNull();
});

it.each([false, true])('keeps native structured editing unchanged with readOnly=%s', async (readOnly) => {
  const onEditFragmentChange = vi.fn();
  const fragments = [{ id: 'f1', kind: 'cell' as const, text: 'old', location: 'A1', readOnly }];
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, {
        name: 'budget.csv',
        body: { kind: 'structured', format: 'csv', fragments },
        notes: [],
        status: { state: 'idle' },
        edit: { fragments, saving: false },
        onEditFragmentChange,
      }),
    ),
  );
  expect([...container.querySelectorAll('button')].some((item) => item.textContent === 'Formatting')).toBe(false);
  expect(container.querySelector('textarea')?.disabled).toBe(readOnly);
  if (!readOnly) {
    await explain('Edit A1', 'new');
    expect(onEditFragmentChange).toHaveBeenCalledExactlyOnceWith('f1', 'new');
  }
});

it('keeps the native image canvas and its tools when no text editor is open', async () => {
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, {
        name: 'image.png',
        body: { kind: 'image', uri: 'file:///image.png', aspectRatio: 2 },
        notes: [],
        status: { state: 'idle' },
        onAddMark: vi.fn(),
      }),
    ),
  );
  expect(button('Move tool').disabled).toBe(false);
  expect(button('Pin tool').disabled).toBe(false);
  expect([...container.querySelectorAll('button')].some((item) => item.textContent === 'Formatting')).toBe(false);
});

it('opens the conversation from the image field only when the host offers one, without a duplicate toolbar slot', async () => {
  await render();
  expect(container.querySelector('[aria-label="Ask Po about drawing.png"]')).toBeNull();
  expect(container.textContent).toContain('0 marks');
  const onOpenConversation = vi.fn();
  await render({ onOpenConversation });
  expect(container.textContent).not.toContain('0 marks');
  expect(button('Review & send').disabled).toBe(true);
  expect(container.querySelector('button[aria-label="Open the conversation"]')).toBeNull();
  const field = container.querySelector<HTMLElement>('[role="button"][aria-label="Ask Po about drawing.png"]')!;
  expect(field.textContent).toBe('Ask Po about this image');
  await act(async () => field.click());
  expect(onOpenConversation).toHaveBeenCalledTimes(1);
  expect(container.querySelector('section')).toBeNull();
  await render({ notes: [note()] });
  expect(button('Review & send').disabled).toBe(false);
  expect(container.querySelector('[aria-label="Ask Po about drawing.png"]')).not.toBeNull();
});

it('offers the Ask Po field under a text document only while no edit or draft is open', async () => {
  const onOpenConversation = vi.fn();
  const base = {
    name: 'notes.md',
    body: { kind: 'text' as const, text: 'abc def' },
    notes: [],
    status: { state: 'idle' as const },
  };
  const field = () => container.querySelector<HTMLElement>('[role="button"][aria-label="Ask Po about notes.md"]');
  await act(async () => root.render(createElement(AuthorDocumentView, base)));
  expect(field()).toBeNull();
  await act(async () => root.render(createElement(AuthorDocumentView, { ...base, onOpenConversation })));
  expect(field()?.textContent).toBe('Ask Po about this document');
  await act(async () => field()!.click());
  expect(onOpenConversation).toHaveBeenCalledOnce();
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, { ...base, onOpenConversation, draft: { x: 0.5, y: 0.5, text: '' } }),
    ),
  );
  expect(field()).toBeNull();
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, { ...base, onOpenConversation, edit: { text: 'abc def', saving: false } }),
    ),
  );
  expect(field()).toBeNull();
});

it('pins text notes in the gutter and offers undo, redo, clear and editing in the text notes list', async () => {
  const onUndo = vi.fn();
  const onClearMarks = vi.fn();
  const onNoteChange = vi.fn();
  const base = {
    name: 'notes.md',
    body: { kind: 'text' as const, text: 'abc def' },
    notes: [{ id: 'n1', x: 0.6, y: 0.4, text: 'Change this' }],
    status: { state: 'idle' as const },
    onUndo,
    onRedo: vi.fn(),
    onClearMarks,
    onNoteChange,
    canUndo: true,
  };
  await act(async () => root.render(createElement(AuthorDocumentView, base)));
  expect(native.surface?.marks?.[0]?.x).toBe(0);
  expect(button('Redo').disabled).toBe(true);
  await act(async () => button('Undo').click());
  await act(async () => button('Clear all marks').click());
  expect(onUndo).toHaveBeenCalledOnce();
  expect(onClearMarks).toHaveBeenCalledOnce();
  await act(async () => native.editor?.onChangeText?.('changed'));
  expect(onNoteChange).toHaveBeenCalledWith(note().id, 'changed');
  // Undo stays reachable after the last note is cleared.
  await act(async () => root.render(createElement(AuthorDocumentView, { ...base, notes: [] })));
  expect(button('Undo').disabled).toBe(false);
});

it.each(['image', 'text', 'structured'] as const)(
  'shows actual request details and earlier history for a native %s document',
  async (kind) => {
    const latest: NonNullable<Props['requests']>[number] = {
      id: 'latest',
      documentPath: 'docs/current.md',
      revision: 3,
      requestText: 'Explain the backoff.',
      status: 'FAILED',
      error: 'Connection dropped',
      createdAt: 3,
      updatedAt: 4,
      regions: [
        {
          id: 'region',
          documentPath: 'docs/current.md',
          revision: 3,
          comment: 'Name the delay.',
          quote: 'Retries three times',
          anchor: { kind: 'text-range', startOffset: 0, endOffset: 19, startLine: 3, endLine: 3 },
          viewport: { width: 400, height: 200 },
          createdAt: 3,
        },
      ],
    };
    const requests = [
      { ...latest, id: 'earlier', status: 'COMPLETE' as const, requestText: 'Earlier instruction', error: undefined },
      latest,
    ];
    const before = JSON.stringify(requests);
    const body: ComponentProps<typeof AuthorDocumentView>['body'] =
      kind === 'image'
        ? props.body
        : kind === 'text'
          ? { kind: 'text', text: 'Current content' }
          : {
              kind: 'structured',
              format: 'csv',
              fragments: [{ id: 'cell', kind: 'cell', text: 'Current cell', location: 'A1' }],
            };
    await act(async () => root.render(createElement(AuthorDocumentView, { ...props, body, requests })));
    if (kind === 'image') await press('Review & send');
    for (const text of [
      'docs/current.md',
      'Line 3',
      'revision 3',
      'Retries three times',
      'Name the delay.',
      'Explain the backoff.',
      'Connection dropped',
      'Stopped with an error',
    ])
      expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('Earlier instruction');
    await press('Earlier requests (1)');
    expect(container.textContent).toContain('Earlier instruction');
    expect(container.textContent).toContain('Agent finished processing this request');
    await press('Earlier requests (1)');
    expect(container.textContent).not.toContain('Earlier instruction');
    expect(JSON.stringify(requests)).toBe(before);
    expect(props.onSend).not.toHaveBeenCalled();
  },
);

it('mounts the measured grid only for opted-in canonical read content and captures only document marks', async () => {
  const onGridLayoutChange = vi.fn();
  const capture = vi.fn((children: ReactNode) => createElement('section', { 'data-captured': true }, children));
  const text = {
    ...props,
    name: 'spec.md',
    body: { kind: 'text' as const, text: '# Canonical' },
    voiceGrid: true,
    onGridLayoutChange,
    captureContent: capture,
  };
  await act(async () => root.render(createElement(AuthorDocumentView, text)));
  expect(native.grid?.body).toEqual(text.body);
  expect(container.querySelector('[data-captured]')?.textContent).toBe('Measured document');
  expect(container.querySelector('[data-captured]')?.textContent).not.toContain('Send');
  await press('Document view Source');
  expect(container.querySelector('[data-testid="grid"]')).toBeNull();
  expect(native.editor?.accessibilityLabel).toBe('Select source text in spec.md');
  await press('Document view Read');
  expect(container.querySelector('[data-testid="grid"]')).not.toBeNull();
  await act(async () =>
    root.render(createElement(AuthorDocumentView, { ...text, edit: { text: '# edit', saving: false } })),
  );
  expect(container.querySelector('[data-testid="grid"]')).toBeNull();
  await act(async () => root.render(createElement(AuthorDocumentView, { ...text, voiceGrid: false })));
  expect(container.querySelector('[data-testid="grid"]')).toBeNull();
  await act(async () =>
    root.render(
      createElement(AuthorDocumentView, { ...text, nativeContent: createElement('span', null, 'host view') }),
    ),
  );
  expect(container.querySelector('[data-testid="grid"]')).toBeNull();
});
it('passes actual fitted image viewport and suppresses grid publication through local review dismissal', async () => {
  const onGridLayoutChange = vi.fn();
  await render({ voiceGrid: true, notes: [note()], onGridLayoutChange });
  expect(native.grid?.onGridLayoutChange).toBe(onGridLayoutChange);
  const viewport = { width: 352, height: 176, zoom: 2, originX: -30, originY: -10 };
  await act(async () => surface().onViewportChange?.(viewport));
  expect(onGridLayoutChange.mock.lastCall).toEqual([undefined]);
  expect(native.grid?.viewport).toEqual(viewport);
  await press('Review & send');
  expect(native.grid?.onGridLayoutChange).toBeUndefined();
  await press('Keep marking');
  expect(native.grid?.onGridLayoutChange).toBeUndefined();
  await act(async () => native.dismiss?.());
  expect(native.grid?.onGridLayoutChange).toBe(onGridLayoutChange);
  await press('More tools');
  expect(onGridLayoutChange.mock.lastCall).toEqual([undefined]);
  expect(native.grid?.onGridLayoutChange).toBeUndefined();
  await press('Arrow tool');
  expect(native.grid?.onGridLayoutChange).toBeUndefined();
  await act(async () => native.dismissTools?.());
  expect(native.grid?.onGridLayoutChange).toBe(onGridLayoutChange);
  await press('More tools, Arrow selected');
  await act(async () => native.dismissTools?.());
  expect(native.grid?.onGridLayoutChange).toBeUndefined();
});
