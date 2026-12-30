import { Children, isValidElement, useEffect, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  capture: vi.fn().mockResolvedValue('YQ=='),
  states: [] as unknown[],
  directory: vi.fn(),
  fileWrite: vi.fn(),
}));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useContext: () => undefined,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
  useEffect: vi.fn(),
  useState: (initial: unknown) => [mocks.states.length ? mocks.states.shift() : initial, vi.fn()],
}));
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }));
vi.mock('react-native-view-shot', () => ({ captureRef: mocks.capture }));
vi.mock('expo-file-system', () => ({
  Directory: { pickDirectoryAsync: mocks.directory },
  FileMode: { WriteOnly: 'w' },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  DownloadIcon: 'DownloadIcon',
  fontOf: () => '',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
  useUnistyles: () => ({
    theme: { colors: { panel: 'white', bg: 'white', deep: 'black', text: 'black', selected: 'green', border: 'grey' } },
  }),
}));

import type { PoNativeTheme } from '@agimon-ai/po-theme';

import {
  createRichActivityRenderers,
  nativeSaveFile,
  isolatedWebViewProps,
  storyInspectSession,
} from '../src/components/richActivity/createRichActivityRenderers';
import { mediaDocument, scriptValue, terminalDocument } from '../src/components/richActivity/offlineDocuments';
import { followTerminal, terminalWriteAck } from '../src/components/richActivity/terminalFollow';

function mount(node: ReactNode): ReactElement<Record<string, unknown>> {
  if (!isValidElement<Record<string, unknown>>(node) || typeof node.type !== 'function')
    throw new Error('Expected renderer component.');
  return (node.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(node.props);
}
function elements(node: ReactNode, name: string): ReactElement<Record<string, unknown>>[] {
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [
    ...(node.type === name ? [node] : []),
    ...Children.toArray(node.props.children as ReactNode).flatMap((child) => elements(child, name)),
  ];
}
const theme = {
  colors: { panel: 'white', bg: 'white', deep: 'black', text: 'black', selected: 'green', border: 'grey' },
} as unknown as PoNativeTheme;

describe('native rich renderer contract', () => {
  it('accepts only the current bounded output acknowledgement', () => {
    const ack = JSON.stringify({ type: 'written', session: 'local', id: 1 });
    expect(terminalWriteAck(ack, 'local', 1)).toBe(true);
    expect(terminalWriteAck(ack, 'other', 1)).toBe(false);
    expect(terminalWriteAck(ack, 'local', 2)).toBe(false);
    expect(
      terminalWriteAck(JSON.stringify({ type: 'written', session: 'local', id: 1, url: '/api' }), 'local', 1),
    ).toBe(false);
    expect(terminalWriteAck('x'.repeat(513), 'local', 1)).toBe(false);
  });
  it('waits for rendered bytes before reading another finite chunk', async () => {
    let complete!: () => void;
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        chunk: 'YQ==',
        offset: 1,
        generation: 'one',
        reset: true,
        exists: true,
        hasMore: true,
        ended: true,
      })
      .mockResolvedValueOnce({
        chunk: 'Yg==',
        offset: 2,
        generation: 'one',
        reset: false,
        exists: true,
        hasMore: false,
        ended: true,
      });
    const write = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const stop = followTerminal({ key: 'terminal', read, write: vi.fn() }, { reset: vi.fn(), write }, vi.fn());
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    complete();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(read.mock.calls[1]!.slice(0, 2)).toEqual([1, 'one']);
    stop();
  });
  it('exports exactly four core callbacks and does not bridge HTML or media', () => {
    const factory = createRichActivityRenderers();
    expect(Object.keys(factory).sort()).toEqual([
      'renderFilePreview',
      'renderMediaPreview',
      'renderRunnerTerminal',
      'renderStoryPreview',
    ]);
    for (const [callback, request] of [
      [factory.renderStoryPreview!, { key: 'story', html: '<h1>Story</h1>', title: 'Story' }],
      [factory.renderFilePreview!, { key: 'file', html: '<script>evil()</script>', title: 'File' }],
      [
        factory.renderMediaPreview!,
        { key: 'media', mimeType: 'audio/wav', data: 'YQ==', path: 'https://never-fetch.test' },
      ],
    ] as const) {
      mocks.states = [];
      const tree = mount((callback as (request: object) => ReactNode)(request));
      const web = elements(tree, 'WebView')[0]!;
      expect(web.props).not.toHaveProperty('onMessage');
      expect(web.props).not.toHaveProperty('injectedJavaScript');
      expect(web.props.source).not.toHaveProperty('uri');
      if (request.key === 'file') expect(web.props.javaScriptEnabled).toBe(false);
      if (request.key === 'media') expect(JSON.stringify(web.props.source)).not.toContain('never-fetch');
    }
  });
  it('blocks remote and file navigation without browser handoff', () => {
    expect(isolatedWebViewProps.originWhitelist).toEqual(['*']);
    for (const url of ['https://evil.test', 'file:///secret', 'data:text/html,evil', 'intent://evil'])
      expect(isolatedWebViewProps.onShouldStartLoadWithRequest({ url })).toBe(false);
    expect(isolatedWebViewProps.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(true);
    expect(isolatedWebViewProps.allowFileAccess).toBe(false);
  });
  it('captures actual native pixels and hands off unprefixed PNG bytes', async () => {
    mocks.states = [true, true, false, '']; // visible, loaded, capturing, error
    const onCapture = vi.fn();
    const tree = mount(
      createRichActivityRenderers().renderStoryPreview!({
        key: 's',
        html: '<h1>Story</h1>',
        title: 'Story',
        onCapture,
      }),
    );
    const button = elements(tree, 'Button')[0]!;
    (button.props.onPress as () => void)();
    await vi.waitFor(() => expect(onCapture).toHaveBeenCalledWith({ data: 'YQ==', mimeType: 'image/png' }));
    expect(mocks.capture).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ format: 'png', result: 'base64' }),
    );
  });
  it('fails closed for invalid media before mounting a WebView', () => {
    mocks.states = [];
    const tree = mount(
      createRichActivityRenderers().renderMediaPreview!({ key: 'm', mimeType: 'text/html', data: 'YQ==' }),
    );
    expect(elements(tree, 'WebView')).toHaveLength(0);
    expect(elements(tree, 'Button')).toHaveLength(0);
  });
  it('saves validated bytes through a person-selected directory, never the supplied path', async () => {
    mocks.states = [];
    mocks.directory.mockResolvedValue({ createFile: vi.fn(() => ({ writeSync: mocks.fileWrite })) });
    const tree = mount(
      createRichActivityRenderers().renderMediaPreview!({
        key: 'm',
        mimeType: 'image/png',
        data: 'YQ==',
        title: '../../image.png',
        path: '/secret',
      }),
    );
    (elements(tree, 'Button')[0]!.props.onPress as () => void)();
    await vi.waitFor(() => expect(mocks.fileWrite).toHaveBeenCalledWith('YQ==', { encoding: 'base64' }));
    expect(mocks.directory).toHaveBeenCalledWith();
  });
  it('packages offline ANSI decoding and real PDF paging without eval or embedded scripting', () => {
    const terminal = terminalDocument('</script>', theme);
    expect(terminal).toContain('new Terminal(');
    expect(terminal).toContain('Uint8Array.from(atob(chunk)');
    expect(terminal).not.toContain('session:"</script>"');
    const pdf = mediaDocument('application/pdf', 'YQ==', theme);
    expect(pdf).toContain('pdfjsWorker');
    expect(pdf).toContain('isEvalSupported:false');
    expect(pdf).toContain('enableScripting:false');
    expect(pdf).toContain('pdf.getPage(number)');
    expect(pdf).toContain('page.render(');
    expect(pdf).not.toContain('ReactNativeWebView');
    expect(scriptValue('</script>')).toBe('"\\u003c/script\\u003e"');
  });
});

describe('native story inspect bridge', () => {
  const nonce = 'n'.repeat(64);
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const view = { scrollX: 0, scrollY: 10, width: 320, height: 480 };
  const reply = (id: number, extra: object = {}, tag = nonce) =>
    JSON.stringify({
      nonce: tag,
      payload: JSON.stringify({ type: 'po-author-html:inspected', id, view, ...extra }),
    });
  const setup = (capture = vi.fn().mockResolvedValue('YQ=='), timeoutMs?: number) => {
    const inject = vi.fn();
    return { inject, capture, session: storyInspectSession({ nonce, inject, capture, timeoutMs }) };
  };

  it('posts an image-free request and resolves only the nonce-tagged reply, ignoring page pixels', async () => {
    const { inject, session } = setup();
    const result = session.handle.inspect(rect);
    expect(inject).toHaveBeenCalledOnce();
    const script = inject.mock.calls[0]![0] as string;
    expect(script).toContain('window.__poInspect');
    expect(script).toContain('"captureImage":false');
    session.receive(reply(1, {}, 'forged'));
    session.receive(JSON.stringify({ payload: JSON.parse(reply(1)).payload }));
    session.receive(reply(2));
    session.receive(
      reply(1, {
        element: { selector: 'main > button', tag: 'button' },
        quote: 'Buy',
        image: 'data:image/png;base64,YQ==',
      }),
    );
    await expect(result).resolves.toEqual({
      view,
      element: { selector: 'main > button', tag: 'button' },
      quote: 'Buy',
    });
  });
  it('rejects oversize relay messages and times out cleanly', async () => {
    vi.useFakeTimers();
    const { session } = setup(undefined, 4000);
    const result = session.handle.inspect(rect);
    const settled = expect(result).rejects.toThrow('in time');
    session.receive(reply(1, { quote: 'x'.repeat(70 * 1024) }));
    session.receive('x'.repeat(200 * 1024));
    await vi.advanceTimersByTimeAsync(4000);
    await settled;
    session.receive(reply(1));
    vi.useRealTimers();
  });
  it('invalidates in-flight inspect and capture when the generation changes', async () => {
    let finish!: (data: string) => void;
    const capture = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const { session } = setup(capture);
    const inspecting = session.handle.inspect(rect);
    const capturing = session.handle.capture();
    session.dispose();
    finish('YQ==');
    session.receive(reply(1));
    await expect(inspecting).rejects.toThrow('changed');
    await expect(capturing).rejects.toThrow('changed');
    await expect(session.handle.inspect(rect)).rejects.toThrow('changed');
  });
  it('returns host-captured PNG bytes and honours abort', async () => {
    const { session } = setup();
    await expect(session.handle.capture()).resolves.toEqual({ data: 'YQ==', mimeType: 'image/png' });
    const controller = new AbortController();
    const result = session.handle.inspect(rect, controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow('cancelled');
    await expect(session.handle.inspect({ ...rect, x: Number.NaN })).rejects.toThrow('Invalid');
  });
  it('wires the relay only for an inspect-ready story and hands the handle out per generation', () => {
    mocks.states = [true, true, false, '']; // visible, loaded, capturing, error
    vi.mocked(useEffect).mockClear();
    const onInspectReady = vi.fn();
    const tree = mount(
      createRichActivityRenderers().renderStoryPreview!({
        key: 's',
        html: '<h1>Story</h1>',
        title: 'Story',
        onInspectReady,
      }),
    );
    const web = elements(tree, 'WebView')[0]!;
    expect(web.props.injectedJavaScriptForMainFrameOnly).toBe(true);
    expect(web.props.onMessage).toEqual(expect.any(Function));
    expect(JSON.stringify(web.props.source)).toContain('__poInspect');
    const effects = vi.mocked(useEffect).mock.calls.map(([effect]) => effect);
    const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    expect(onInspectReady).toHaveBeenCalledWith(
      expect.objectContaining({ inspect: expect.any(Function), capture: expect.any(Function) }),
    );
    for (const cleanup of cleanups) cleanup();
    expect(onInspectReady).toHaveBeenLastCalledWith(undefined);
  });
});

it('exports above 5 MiB in serial bounded chunks without giving the host a URL', async () => {
  const size = 6 * 1024 * 1024 + 7;
  let offset = 0;
  const close = vi.fn();
  const remove = vi.fn();
  const handle = {
    get offset() {
      return offset;
    },
    writeBytesSync: vi.fn((bytes: Uint8Array) => {
      offset += bytes.length;
    }),
    close,
  };
  mocks.directory.mockResolvedValue({
    list: () => [],
    createFile: () => ({
      open: (mode: string) => {
        expect(mode).toBe('w');
        return handle;
      },
      get size() {
        return offset;
      },
      delete: remove,
    }),
  });
  const read = vi.fn(async (from: number, count: number) => {
    expect(from).toBe(offset);
    expect(count).toBeLessThanOrEqual(1024 * 1024);
    return new Uint8Array(count);
  });
  await nativeSaveFile({ name: 'bundle.zip', mimeType: 'application/zip', size, read });
  expect(offset).toBe(size);
  expect(read).toHaveBeenCalledTimes(7);
  expect(close).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
});
it('rejects overwrite and removes partial exports on incomplete bytes or cancellation', async () => {
  const createFile = vi.fn();
  mocks.directory.mockResolvedValue({ list: () => [{ name: 'same.bin' }], createFile });
  await expect(
    nativeSaveFile({ name: 'same.bin', mimeType: 'application/octet-stream', size: 1, read: vi.fn() }),
  ).rejects.toThrow('already exists');
  expect(createFile).not.toHaveBeenCalled();
  const close = vi.fn();
  const remove = vi.fn();
  mocks.directory.mockResolvedValue({
    list: () => [],
    createFile: () => ({ open: () => ({ writeBytesSync: vi.fn(), close }), delete: remove }),
  });
  await expect(
    nativeSaveFile({
      name: 'partial.bin',
      mimeType: 'application/octet-stream',
      size: 2,
      read: async () => new Uint8Array(1),
    }),
  ).rejects.toThrow('incomplete');
  expect(close).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  for (const name of ['../bad', '.', 'bad\nname'])
    await expect(nativeSaveFile({ name, mimeType: 'text/plain', size: 0, read: vi.fn() })).rejects.toThrow('filename');
});

it('cancels between read and write and cleans the file without writing cancelled bytes', async () => {
  const controller = new AbortController();
  const close = vi.fn();
  const remove = vi.fn();
  const writeBytes = vi.fn();
  mocks.directory.mockResolvedValue({
    list: () => [],
    createFile: () => ({ open: () => ({ writeBytesSync: writeBytes, close }), delete: remove }),
  });
  await expect(
    nativeSaveFile({
      name: 'cancel.bin',
      mimeType: 'application/octet-stream',
      size: 1,
      signal: controller.signal,
      read: async () => {
        controller.abort();
        return new Uint8Array(1);
      },
    }),
  ).rejects.toThrow('cancelled');
  expect(writeBytes).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
});
