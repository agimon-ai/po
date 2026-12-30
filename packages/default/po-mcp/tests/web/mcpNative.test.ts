import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Node-only native host contract harness. Hook values persist between explicit
// renders, so invoking a disclosure exercises its actual state updater.
const host = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  buttons: [] as { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }[],
  copies: [] as { text: string; label?: string }[],
  images: [] as { source: { uri: string } }[],
}));
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = host.cursor++;
      if (!(slot in host.states)) host.states[slot] = initial;
      return [
        host.states[slot],
        (next: unknown) => {
          host.states[slot] = typeof next === 'function' ? next(host.states[slot]) : next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => {
  const View = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const Pressable = (props: (typeof host.buttons)[number]) => {
    host.buttons.push(props);
    return createElement('button', null, props.children);
  };
  return {
    Text: View,
    View,
    ScrollView: View,
    Pressable,
    Image: (props: (typeof host.images)[number]) => {
      host.images.push(props);
      return null;
    },
    Linking: { openURL: vi.fn() },
  };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ ink: () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components', () => {
  const View = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Button: (props: (typeof host.buttons)[number]) => {
      host.buttons.push(props);
      return createElement('button', null, props.children);
    },
    CopyButton: (props: (typeof host.copies)[number]) => {
      host.copies.push(props);
      return null;
    },
    fontOf: () => '',
    MessageItem: ({
      children,
      defaultExpanded,
    }: {
      children: (input: { expanded: boolean }) => ReactNode;
      defaultExpanded: boolean;
    }) => children({ expanded: defaultExpanded }),
    MessageItemBody: View,
    MessageItemHeader: View,
    MessageItemStatus: View,
    toolTone: () => 'ok',
    Dot: () => null,
    KebabIcon: () => null,
    Spinner: () => null,
  };
});

import {
  McpSessionServers,
  type McpSessionServerRow,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/McpSessionServers.native';
import { McpToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/McpToolMessage.native';

const serverModule = 'react-dom/server';
const { renderToStaticMarkup }: { renderToStaticMarkup(element: ReactNode): string } = await import(serverModule);
function render(element: ReactNode) {
  host.cursor = 0;
  host.buttons = [];
  host.copies = [];
  host.images = [];
  return renderToStaticMarkup(element);
}
function press(label: string) {
  const button = host.buttons.find(
    (button) =>
      [button.children]
        .flat()
        .map((child) => (typeof child === 'string' ? child : ''))
        .join('') === label,
  );
  expect(button, label).toBeDefined();
  button!.onPress!();
}
function props(overrides: Partial<Parameters<typeof toolMessagePropsFixture>[0]> = {}) {
  return { ...toolMessagePropsFixture({ toolName: 'linear_list_issues', ...overrides }).props, defaultExpanded: true };
}
beforeEach(() => {
  host.states = [];
});

describe('native bounded MCP result contracts', () => {
  it('reveals 12 then 24 lines and reaches the complete multiline output', () => {
    const output = Array.from({ length: 70 }, (_, i) => `row-${i + 1}.`).join('\n');
    const element = createElement(McpToolMessage, props({ args: {}, output }));
    let html = render(element);
    expect(html).toContain('row-12.');
    expect(html).not.toContain('row-13.');
    press('Show more output');
    html = render(element);
    expect(html).toContain('row-24.');
    expect(html).not.toContain('row-25.');
    for (let i = 0; i < 4; i++) {
      press('Show more output');
      html = render(element);
    }
    expect(html).toContain(output);
    expect(
      host.buttons.some(
        (button) =>
          [button.children]
            .flat()
            .map((child) => (typeof child === 'string' ? child : ''))
            .join('') === 'Show more output',
      ),
    ).toBe(false);
  });

  it('bounds single-line output by 640 characters without splitting a surrogate pair', () => {
    const output = `${'x'.repeat(639)}😀${'y'.repeat(700)}`;
    const element = createElement(McpToolMessage, props({ args: {}, output }));
    let html = render(element);
    expect(html).toContain(`${'x'.repeat(639)}</div>`);
    expect(html).not.toContain('😀');
    press('Show more output');
    html = render(element);
    expect(html).toContain(output.slice(0, 1280));
    expect(html).not.toContain(output);
    press('Show more output');
    expect(render(element)).toContain(output);
  });

  it('mounts one image and two typed blocks, reveals all, and always copies originals', () => {
    const resource = 'Resource text. '.repeat(200);
    const structured = { notes: 'Structured text. '.repeat(200) };
    const args = { query: 'Input text. '.repeat(200) };
    const element = createElement(
      McpToolMessage,
      props({
        args,
        output: '',
        result: {
          content: Array.from({ length: 3 }, (_, i) => ({
            type: 'image' as const,
            mimeType: 'image/png',
            data: `image${i}`,
          })),
          details: {
            server: 'exact',
            tool: 'identity',
            blocks: [
              { type: 'resource', uri: 'file:///text', text: resource },
              { type: 'structured', value: structured },
              { type: 'resource_link', uri: 'https://example.com', name: 'Linked resource' },
              { type: 'resource', uri: 'file:///binary', mimeType: 'application/octet-stream', blob: 'AA==' },
              { type: 'audio', mimeType: 'audio/wav', data: 'AA==' },
            ],
          },
        },
      }),
    );
    let html = render(element);
    expect(host.images).toHaveLength(1);
    expect(html).not.toContain('Linked resource');
    expect(host.copies.map((copy) => copy.text)).toEqual([
      JSON.stringify(args, null, 2),
      resource,
      JSON.stringify(structured, null, 2),
    ]);
    expect(html).not.toContain(resource);
    press('Show more images');
    press('Show more blocks');
    html = render(element);
    expect(host.images).toHaveLength(2);
    expect(html).toContain('Linked resource');
    expect(html).toContain('binary application/octet-stream');
    expect(html).not.toContain('audio/wav');
    press('Show more images');
    press('Show more blocks');
    html = render(element);
    expect(host.images.map((image) => image.source.uri)).toEqual([
      'data:image/png;base64,image0',
      'data:image/png;base64,image1',
      'data:image/png;base64,image2',
    ]);
    expect(html).toContain('audio · audio/wav');
    expect(host.buttons.some((button) => button.children === 'Show more blocks')).toBe(false);
    expect(host.buttons.some((button) => button.children === 'Show more images')).toBe(false);
    expect(host.copies.map((copy) => copy.text)).toContain(resource);
    // Each bounded source can be reached in full, without changing copy inputs.
    for (
      let i = 0;
      i < 20 && host.buttons.some((button) => [button.children].flat().some((child) => child === 'Show more source'));
      i++
    ) {
      press('Show more source');
      html = render(element);
    }
    expect(html).toContain(resource);
    expect(html).toContain(args.query);
    expect(html).toContain(structured.notes);
  });

  it('keeps revealed text bounded when streaming appends, then preserves the completed result', () => {
    const output = Array.from({ length: 40 }, (_, i) => `stream-${i + 1}.`).join('\n');
    const initial = props({ args: {}, output, running: true });
    let html = render(createElement(McpToolMessage, initial));
    expect(html).toContain('stream-12.');
    expect(html).not.toContain('stream-13.');
    press('Show more output');
    html = render(createElement(McpToolMessage, { ...initial, output: `${output}\nlast-line`, running: false }));
    expect(html).toContain('stream-24.');
    expect(html).not.toContain('stream-25.');
    press('Show more output');
    render(createElement(McpToolMessage, { ...initial, output: `${output}\nlast-line`, running: false }));
    press('Show more output');
    html = render(createElement(McpToolMessage, { ...initial, output: `${output}\nlast-line`, running: false }));
    expect(html).toContain('last-line');
  });

  it('keeps exact details identity and the longest server-prefix fallback', () => {
    const base = props({
      toolName: 'github_enterprise_search',
      statuses: { 'po-mcp': 'github,github_enterprise' },
      args: {},
    });
    expect(render(createElement(McpToolMessage, base))).toContain('github_enterprise / ');
    expect(
      render(
        createElement(McpToolMessage, {
          ...base,
          result: { content: [], details: { server: 'exact-server', tool: 'exact-tool' } },
        }),
      ),
    ).toContain('exact-server / ');
    expect(render(createElement(McpToolMessage, { ...base, statuses: {} }))).toContain('github / ');
  });

  it('keeps collapsed content unmounted and the native App fallback visible', () => {
    const element = createElement(McpToolMessage, {
      ...props({
        output: 'secret',
        result: { content: [], details: { app: { version: 1, resourceUri: 'ui://app' } } },
      }),
      defaultExpanded: false,
    });
    const html = render(element);
    expect(html).not.toContain('secret');
    expect(html).toContain('This MCP App is not available on this device.');
    expect(host.copies).toHaveLength(0);
    expect(host.images).toHaveLength(0);
  });

  it('hands App rendering to the session host without exposing the resource or result', () => {
    const renderMcpApp = vi.fn(() => createElement('span', null, 'host App'));
    const input = {
      ...props({
        output: '',
        result: { content: [], details: { app: { version: 1, resourceUri: 'ui://app' } } },
      }),
      renderMcpApp,
    };
    const html = render(createElement(McpToolMessage, input));
    expect(html).toContain('host App');
    expect(html).not.toContain('not available on this device');
    expect(renderMcpApp).toHaveBeenCalledWith({
      key: `${input.sessionId}:${input.toolCallId}`,
      toolCallId: input.toolCallId,
    });
  });

  it.each([
    { running: true, isError: false, output: '', status: 'running' },
    { running: false, isError: true, output: 'Request failed', status: 'failed' },
    { running: false, isError: false, output: '', status: 'done' },
  ])('preserves $status status', ({ status, ...input }) => {
    const html = render(createElement(McpToolMessage, props({ args: {}, ...input })));
    expect(html).toContain(status);
    if (input.output) expect(html).toContain(input.output);
  });

  it('keeps all server actions but reveals tools from one more nonempty server per press', () => {
    const servers: McpSessionServerRow[] = [
      { name: 'auth', state: 'needs-auth', tools: [] },
      { name: 'cloudflare', state: 'not-connected', oauthEligible: true, tools: [] },
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `server-${i}`,
        state: 'connected' as const,
        tools: [{ name: `tool-${i}`, active: true, tokens: 42 }],
      })),
    ];
    const authorize = vi.fn();
    const manage = vi.fn();
    const openTool = vi.fn();
    const element = createElement(McpSessionServers, {
      servers,
      onAuthorize: authorize,
      onOpenServer: manage,
      onOpenTool: openTool,
    });
    let html = render(element);
    for (const server of servers) expect(html).toContain(server.name);
    expect(html).toContain('tool-0');
    expect(html).not.toContain('tool-1');
    host.buttons.find((button) => button.accessibilityLabel === 'Sign in: auth')!.onPress!();
    host.buttons.find((button) => button.accessibilityLabel === 'Manage server-2')!.onPress!();
    expect(authorize).toHaveBeenCalledWith('auth');
    host.buttons.find((button) => button.accessibilityLabel === 'Sign in: cloudflare')!.onPress!();
    expect(authorize).toHaveBeenCalledWith('cloudflare');
    expect(manage).toHaveBeenCalledWith('server-2');
    press('Show more server tools');
    html = render(element);
    expect(html).toContain('tool-1');
    expect(html).not.toContain('tool-2');
    press('Show more server tools');
    html = render(element);
    expect(html).toContain('tool-2');
    expect(host.buttons.some((button) => button.children === 'Show more server tools')).toBe(false);
    host.buttons.find((button) => button.accessibilityLabel === 'Open schema for tool-2')!.onPress!();
    expect(openTool).toHaveBeenCalledWith('server-2', 'tool-2');
  });
});

it('translates native MCP chrome and statuses while leaving tool data and copied input intact', () => {
  registerLocaleCatalog('zh-CN', {
    'mcp.ui.input': '输入',
    'mcp.ui.output': '输出',
    'mcp.ui.failedLabel': '失败',
  });
  setLocale('zh-CN');
  try {
    const args = { query: 'Keep this prompt and API_KEY unchanged' };
    const html = render(createElement(McpToolMessage, props({ args, output: 'RAW server output', isError: true })));
    expect(html).toContain('输入');
    expect(html).toContain('失败');
    expect(html).toContain('RAW server output');
    expect(host.copies[0].text).toBe(JSON.stringify(args, null, 2));
  } finally {
    resetLocaleForTests();
  }
});
