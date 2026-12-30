/// <reference lib="dom" />
// @vitest-environment jsdom
import type { SlotDeclaration } from '@agimon-ai/po-core/native';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { Alert, Linking } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type TextProps = { children?: ReactNode; onPress?: () => void };
type ListInput = {
  renderItem: (input: { item: string; index: number }) => ReactElement | null;
  renderScrollComponent?: unknown;
};
const calls = vi.hoisted(() => ({
  text: vi.fn(),
  list: vi.fn(),
  image: vi.fn(),
  sheetScroll: () => null,
}));
vi.mock('react-native', () => {
  const Host = ({ children }: TextProps) => createElement('div', null, children);
  return {
    View: Host,
    ScrollView: Host,
    Image: (props: { source?: { uri?: string }; onError?: () => void }) => {
      calls.image(props);
      return createElement('img', { src: props.source?.uri });
    },
    Alert: { alert: vi.fn() },
    Pressable: ({ children, onPress, accessibilityLabel }: TextProps & { accessibilityLabel: string }) =>
      createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
    Text: (props: TextProps) => {
      calls.text(props);
      return createElement('span', null, props.children);
    },
    Linking: { openURL: vi.fn() },
    Platform: { OS: 'ios', select: () => '' },
  };
});
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: (_, key) => (key === 'face' ? () => ({}) : {}) }) },
}));
vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: ListInput) => {
    calls.list(props);
    return null;
  },
}));
vi.mock('@gorhom/bottom-sheet', () => ({ useBottomSheetScrollableCreator: () => calls.sheetScroll }));
vi.mock('@agimon-ai/po-native-components/shell', async () => await import('../src/lib/insideSheet'));
vi.mock('../src/icons/icons', () => ({ ChevronDownIcon: () => null, ChevronRightIcon: () => null }));
vi.mock('../src/components/Button', () => ({ Button: () => null }));
vi.mock('../src/components/CopyButton', () => ({ CopyButton: () => null }));
vi.mock('../src/components/ShowMore', () => ({
  ShowMore: ({ label, summary, onPress }: { label: string; summary?: string; onPress: () => void }) =>
    createElement('button', { onClick: onPress }, summary, label),
}));
vi.mock('../src/lib/markdown', async (original) => {
  const actual = await original<typeof import('../src/lib/markdown')>();
  return { ...actual, parseMarkdown: vi.fn(actual.parseMarkdown) };
});

import { AgentAvatar } from '../src/components/AgentAvatar';
import { LinkText } from '../src/components/LinkText';
import { List, type ListProps } from '../src/components/List';
import { Markdown, type MarkdownImageLoader } from '../src/components/Markdown';
import { authorImageOpener, ToolResultImage, type ToolResultImageProps } from '../src/components/ToolResultImage';
import { InsideSheetContext } from '../src/lib/insideSheet';
import { parseMarkdown } from '../src/lib/markdown';

// react-dom is installed without its optional declarations, as in the native runner tests.
const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it('keeps the FlashList adapter stable until the caller changes its renderer', async () => {
  const renderItem = vi.fn((item: string, index: number) => createElement('span', null, `${index}:${item}`));
  const data = ['one'];
  const keyExtractor = (item: string) => item;
  const render = async (renderer: ListProps<string>['renderItem'] = renderItem) => {
    await act(async () => root.render(createElement(List<string>, { data, keyExtractor, renderItem: renderer })));
    return (calls.list.mock.lastCall![0] as ListInput).renderItem;
  };
  const adapter = await render();
  expect(await render()).toBe(adapter);
  expect(adapter({ item: 'one', index: 3 })).toEqual(createElement('span', null, '3:one'));
  expect(renderItem).toHaveBeenLastCalledWith('one', 3);
  const replacement = vi.fn(() => null);
  const next = await render(replacement);
  expect(next).not.toBe(adapter);
  expect(next({ item: 'two', index: 4 })).toBeNull();
  expect(replacement).toHaveBeenCalledWith('two', 4);
});

it('scrolls a list through the sheet only when it renders inside one', async () => {
  const list = createElement(List<string>, { data: ['one'], keyExtractor: (item) => item, renderItem: () => null });
  await act(async () => root.render(list));
  expect((calls.list.mock.lastCall![0] as ListInput).renderScrollComponent).toBeUndefined();
  await act(async () => root.render(createElement(InsideSheetContext.Provider, { value: true }, list)));
  expect((calls.list.mock.lastCall![0] as ListInput).renderScrollComponent).toBe(calls.sheetScroll);
});

it('skips Markdown descendants for equal props but updates text and file callbacks', async () => {
  const openFirst = vi.fn();
  const openNext = vi.fn();
  const firstLink = vi.fn(() => openFirst);
  const nextLink = vi.fn(() => openNext);
  const render = async (text = '`file.ts`', onFileLink = firstLink) => {
    await act(async () => root.render(createElement(Markdown, { text, onFileLink })));
  };
  await render();
  const count = calls.text.mock.calls.length;
  expect(firstLink).toHaveBeenCalledWith('file.ts');
  await render();
  expect(calls.text).toHaveBeenCalledTimes(count);
  expect(parseMarkdown).toHaveBeenCalledTimes(1);
  await render('`file.ts`', nextLink);
  expect(nextLink).toHaveBeenCalledWith('file.ts');
  const linked = calls.text.mock.calls.map(([props]) => props as TextProps).findLast((props) => props.onPress);
  linked!.onPress!();
  expect(openNext).toHaveBeenCalledTimes(1);
  expect(openFirst).not.toHaveBeenCalled();
  expect(parseMarkdown).toHaveBeenCalledTimes(1);
  await render('changed text', nextLink);
  expect(parseMarkdown).toHaveBeenCalledTimes(2);
  expect(calls.text.mock.lastCall![0].children).toEqual(['changed text']);
});

it('updates image loader identity and disposes the previous image without reloading for equal props', async () => {
  const disposeFirst = vi.fn();
  const disposeNext = vi.fn();
  const first: MarkdownImageLoader = vi.fn(async () => ({ url: 'data:image/png;base64,AA==', dispose: disposeFirst }));
  const next: MarkdownImageLoader = vi.fn(async () => ({ url: 'data:image/png;base64,AQ==', dispose: disposeNext }));
  const render = async (loadImage = first) => {
    await act(async () => root.render(createElement(Markdown, { text: '![preview](image.png)', loadImage })));
  };
  await render();
  expect(first).toHaveBeenCalledTimes(1);
  await render();
  expect(first).toHaveBeenCalledTimes(1);
  expect(disposeFirst).not.toHaveBeenCalled();
  await render(next);
  expect(disposeFirst).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledWith('image.png');
  await act(async () => root.render(null));
  expect(disposeNext).toHaveBeenCalledTimes(1);
});

it.each(['@artifact:generated-images/concept%20one.png', 'artifact:generated-images/concept%20one.png'])(
  'loads %s through the host as a canonical artifact reference',
  async (reference) => {
    const dispose = vi.fn();
    const loadImage: MarkdownImageLoader = vi.fn(async () => ({ url: 'data:image/png;base64,AA==', dispose }));
    await act(async () => root.render(createElement(Markdown, { text: `![concept](${reference})`, loadImage })));
    expect(loadImage).toHaveBeenCalledExactlyOnceWith('artifact:generated-images/concept one.png');
    await act(async () => root.render(null));
    expect(dispose).toHaveBeenCalledOnce();
  },
);

async function press(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.endsWith(label));
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it('reveals every remaining part and nested preview with one tap', async () => {
  const paragraph = 'a'.repeat(2000);
  const code = Array.from({ length: 40 }, (_, i) => `const item${i} = ${i};`).join('\n');
  const text = [
    paragraph,
    '```ts\n' + code + '\n```',
    'first | second | third | fourth | fifth\n--- | --- | --- | --- | ---\n' +
      'cell'.repeat(100) +
      ' | b | c | d | last cell',
    ...Array.from({ length: 60 }, (_, i) => `paragraph${i}`),
    '> - one\n> - two\n> - three\n> - four',
  ].join('\n\n');
  await act(async () => root.render(createElement(Markdown, { text })));
  expect(container.textContent).toContain('3 of 64 parts');
  expect(container.textContent).not.toContain(paragraph);
  expect(container.textContent).not.toContain('const item39');
  expect(container.textContent).not.toContain('paragraph59');
  await press('Show more');
  expect(container.textContent).toContain(paragraph);
  expect(container.textContent).toContain('const item39');
  expect(container.textContent).toContain('last cell');
  expect(container.textContent).toContain('cell'.repeat(100));
  expect(container.textContent).toContain('paragraph59');
  expect(container.textContent).toContain('four');
  expect(container.querySelector('button')).toBeNull();
  await act(async () => root.render(createElement(Markdown, { text: text + '\n\nappended part' })));
  expect(container.textContent).toContain('appended part');
  expect(container.querySelector('button')).toBeNull();
});

it('retains paragraph links and full reveal on append, resets on replacement', async () => {
  const text = 'a'.repeat(630) + '[linked](https://example.com) ' + 'z'.repeat(1500);
  await act(async () => root.render(createElement(Markdown, { text })));
  const linked = calls.text.mock.calls.map(([props]) => props as TextProps).findLast((props) => props.onPress);
  expect(linked).toBeDefined();
  await press('Show more');
  expect(container.textContent).toContain('z'.repeat(1500));
  expect(container.querySelector('button')).toBeNull();
  await act(async () => root.render(createElement(Markdown, { text: text + ' tail' })));
  expect(container.textContent).toContain('z'.repeat(1500) + ' tail');
  expect(container.querySelector('button')).toBeNull();
  await act(async () => root.render(createElement(Markdown, { text: 'b'.repeat(2000) })));
  expect(container.textContent).not.toContain('b'.repeat(2000));
  expect(container.textContent).not.toContain('characters');
  expect(container.textContent).not.toContain('Show more text');
  expect(container.querySelector('button')).not.toBeNull();
});

const pressed = () => calls.text.mock.calls.map(([props]) => props as TextProps).findLast((props) => props.onPress);

it('opens a bare URL in a reply in the system browser', async () => {
  vi.mocked(Linking.openURL).mockResolvedValue(undefined);
  await act(async () => root.render(createElement(Markdown, { text: 'see https://example.com.' })));
  pressed()!.onPress!();
  expect(Linking.openURL).toHaveBeenCalledWith('https://example.com/');
});

it('links plain text and hands a long press on a link to the caller', async () => {
  vi.mocked(Linking.openURL).mockResolvedValue(undefined);
  const onLongPress = vi.fn();
  await act(async () => root.render(createElement(LinkText, { text: 'go https://a.com/x now', onLongPress })));
  expect(container.textContent).toBe('go https://a.com/x now');
  const link = pressed() as TextProps & { onLongPress?: () => void };
  link.onPress!();
  link.onLongPress!();
  expect(Linking.openURL).toHaveBeenCalledWith('https://a.com/x');
  expect(onLongPress).toHaveBeenCalledOnce();
});

it('draws references through the host renderer and keeps declined ones as text', async () => {
  const onLongPress = vi.fn();
  const renderReference = vi.fn((reference: string, options?: { onLongPress?: () => void }) =>
    reference.startsWith('session:') ? createElement('b', { onClick: options?.onLongPress }, 'Chip') : undefined,
  );
  await act(async () =>
    root.render(createElement(LinkText, { text: 'ask @session:git or @nope:x', onLongPress, renderReference })),
  );
  expect(container.textContent).toBe('ask Chip or @nope:x');
  expect(renderReference).toHaveBeenCalledWith('session:git', { onLongPress });
  container.querySelector('b')!.click();
  expect(onLongPress).toHaveBeenCalledOnce();
});

it('draws a code span that is exactly one reference as a chip, and keeps a declined one as code', async () => {
  const onFileLink = vi.fn(() => undefined);
  const renderReference = vi.fn((reference: string) =>
    reference === 'artifact:a.png' ? createElement('b', null, 'a.png') : undefined,
  );
  await act(async () =>
    root.render(
      createElement(Markdown, { text: '`@artifact:a.png` `@nope:x` `@artifact:a.png.`', onFileLink, renderReference }),
    ),
  );
  expect(container.querySelector('b')?.textContent).toBe('a.png');
  expect(container.textContent).toContain('@nope:x');
  expect(container.textContent).toContain('@artifact:a.png.');
  expect(renderReference.mock.calls.map(([reference]) => reference)).toEqual(['artifact:a.png', 'nope:x']);
  // The trailing-punctuation span is ordinary code, so the file handler still sees it.
  expect(onFileLink).toHaveBeenCalledWith('@artifact:a.png.');
});
it('forwards a long press to prose, links and the reference renderer', async () => {
  const onLongPress = vi.fn();
  const renderReference = vi.fn((reference: string, options?: { onLongPress?: () => void }) =>
    reference === 'session:git' ? createElement('b', { onClick: options?.onLongPress }, 'Chip') : undefined,
  );
  await act(async () =>
    root.render(
      createElement(Markdown, {
        text: '- item\n\nhello [site](https://a.com) @session:git',
        renderReference,
        onLongPress,
      }),
    ),
  );
  expect(renderReference).toHaveBeenCalledWith('session:git', { onLongPress });
  const texts = calls.text.mock.calls.map(([props]) => props as TextProps & { onLongPress?: () => void });
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.every((props) => props.onLongPress === onLongPress)).toBe(true);
  container.querySelector('b')!.click();
  expect(onLongPress).toHaveBeenCalledOnce();
});

it('makes drawn images tappable and leaves them plain without a handler', async () => {
  const onImagePress = vi.fn();
  const text = '![chart](https://a.com/c.png)';
  await act(async () => root.render(createElement(Markdown, { text })));
  expect(container.querySelector('button')).toBeNull();
  await act(async () => root.render(createElement(Markdown, { text, onImagePress })));
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="chart"]')!;
  expect(button.querySelector('img')?.getAttribute('src')).toBe('https://a.com/c.png');
  button.click();
  expect(onImagePress).toHaveBeenCalledExactlyOnceWith({
    src: 'https://a.com/c.png',
    uri: 'https://a.com/c.png',
    alt: 'chart',
  });
});

it('pages table rows, columns and cell text independently', async () => {
  const header = Array.from({ length: 8 }, (_, i) => `column${i}`);
  const rows = Array.from({ length: 21 }, (_, i) => [
    i === 0 ? 'x'.repeat(400) : `row${i}`,
    ...header.slice(1).map((_, j) => `value${i}:${j}`),
  ]);
  const text = [header.join('|'), header.map(() => '---').join('|'), ...rows.map((row) => row.join('|'))].join('\n');
  await act(async () => root.render(createElement(Markdown, { text })));
  expect(container.textContent).not.toContain('column4');
  expect(container.textContent).not.toContain('row10');
  expect(container.textContent).toContain('x'.repeat(160));
  expect(container.textContent).not.toContain('x'.repeat(161));
  await press('Show more columns');
  expect(container.textContent).toContain('column7');
  await press('Show more rows');
  expect(container.textContent).toContain('row19');
  await press('Show more rows');
  expect(container.textContent).toContain('row20');
  await press('Show more cell text');
  expect(container.textContent).toContain('x'.repeat(320));
});

it('reveals relative images with their complete source and disposes them on replacement', async () => {
  const dispose = vi.fn();
  const loadImage: MarkdownImageLoader = vi.fn(async () => ({ url: 'data:image/png;base64,AA==', dispose }));
  const text = 'a'.repeat(640) + ' ![preview](folder/image%20name.png)';
  await act(async () => root.render(createElement(Markdown, { text, loadImage })));
  expect(loadImage).not.toHaveBeenCalled();
  await press('Show more');
  expect(loadImage).toHaveBeenCalledExactlyOnceWith('folder/image name.png');
  await act(async () => root.render(createElement(Markdown, { text: 'replacement', loadImage })));
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('keeps the original inline-code file destination when its visible label crosses the reveal boundary', async () => {
  const open = vi.fn();
  const resolve = vi.fn((path: string) => (path === 'src/app.tsx' ? open : undefined));
  await act(async () =>
    root.render(
      createElement(Markdown, {
        text: 'x'.repeat(635) + '`src/app.tsx`',
        onFileLink: resolve,
      }),
    ),
  );
  expect(resolve).toHaveBeenLastCalledWith('src/app.tsx');
  const link = calls.text.mock.calls.map(([props]) => props as TextProps).findLast((props) => props.onPress);
  expect(link?.children).toBe('src/a');
  link!.onPress!();
  expect(open).toHaveBeenCalledOnce();
});

it('opens inline tool images in Author with the owning session and focuses the tab', async () => {
  const tab = { id: 'author-image', label: 'Picture', panel: () => null };
  const createImageTab = vi.fn(async () => tab);
  const host = {
    sessionId: 'host-a::session-a',
    slotData: (slot: SlotDeclaration<unknown>) => {
      const data = slot.parse!({ version: 1, createImageTab });
      return data === null ? [] : [{ data }];
    },
    openTransientTab: vi.fn(),
    openTab: vi.fn(),
  } as unknown as ToolResultImageProps['host'];
  await act(async () =>
    root.render(
      createElement(ToolResultImage, { host, data: 'AQID', mimeType: 'image/png', accessibilityLabel: 'Picture' }),
    ),
  );
  expect(createImageTab).not.toHaveBeenCalled();
  const button = container.querySelector('button')!;
  expect(button.getAttribute('aria-label')).toBe('Open Picture in Author');
  await act(async () => button.click());
  expect(createImageTab).toHaveBeenCalledExactlyOnceWith({
    sessionId: host.sessionId,
    data: 'AQID',
    mimeType: 'image/png',
    title: 'Picture',
  });
  expect(host.openTransientTab).toHaveBeenCalledWith(tab);
  expect(host.openTab).toHaveBeenCalledWith(tab.id);
  createImageTab.mockRejectedValueOnce(new Error('Image too large'));
  await act(async () => button.click());
  expect(Alert.alert).toHaveBeenCalledWith("Couldn't open this image", 'Image too large');
  expect(host.openTransientTab).toHaveBeenCalledTimes(1);
  // The outputs sheet opens the same canvas from its own button.
  await authorImageOpener(host)!({ data: 'BAUG', mimeType: 'image/png', title: 'Chart' });
  expect(createImageTab).toHaveBeenLastCalledWith({
    sessionId: host.sessionId,
    data: 'BAUG',
    mimeType: 'image/png',
    title: 'Chart',
  });
  expect(host.openTab).toHaveBeenCalledTimes(2);
});

it.each([null, 'session-a'])(
  'keeps a static thumbnail without an Author image action (session %s)',
  async (sessionId) => {
    const host = { sessionId, slotData: () => [] } as unknown as ToolResultImageProps['host'];
    await act(async () => root.render(createElement(ToolResultImage, { host, data: 'AQID', mimeType: 'image/png' })));
    expect(container.querySelector('button')).toBeNull();
    expect(authorImageOpener(host)).toBeUndefined();
  },
);

it('renders AgentAvatar image when provided, falls back to initials on error, and retries on new URI', async () => {
  const firstUri = 'data:image/png;base64,AAAA';
  const nextUri = 'data:image/png;base64,BBBB';

  await act(async () => root.render(createElement(AgentAvatar, { name: 'Faris', image: firstUri })));
  expect(container.querySelector('img')?.getAttribute('src')).toBe(firstUri);
  expect(container.textContent).toBe('');

  const lastImageProps = calls.image.mock.lastCall?.[0] as { onError?: () => void };
  expect(typeof lastImageProps?.onError).toBe('function');
  await act(async () => lastImageProps.onError?.());

  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toBe('F');

  await act(async () => root.render(createElement(AgentAvatar, { name: 'Faris', image: nextUri })));
  expect(container.querySelector('img')?.getAttribute('src')).toBe(nextUri);
  expect(container.textContent).toBe('');
});
