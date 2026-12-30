import { AppBridge, type McpUiStyles, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import { Data, Effect } from 'effect';

import { mcpAppCsp, mcpAppDocument, mcpAppRelayHtml } from './mcpAppSandbox';
import { mcpOpenAiScript } from './mcpOpenAiBootstrap';

class McpAppClosedError extends Data.TaggedError('McpAppClosedError')<{ message: string }> {}

type CallToolResult = Awaited<ReturnType<NonNullable<AppBridge['oncalltool']>>>;
const MAX_HEIGHT = 1200;
const MIN_HEIGHT = 80;
const OPEN_TIMEOUT = 15_000;
const LEGACY_CHANNEL = 'po.openai';

export interface McpAppFrameOptions {
  data: {
    html: string;
    protocol: 'mcp' | 'openai';
    resourceMeta: Record<string, unknown>;
    args: Record<string, unknown>;
    result: { content: unknown[]; structuredContent?: unknown; _meta?: Record<string, unknown>; isError?: boolean };
    tool: {
      name: string;
      description: string;
      inputSchema: { type: 'object'; [key: string]: unknown };
      _meta: Record<string, unknown>;
    };
    readOnly: boolean;
  };
  toolCallId: string;
  savedState: unknown;
  hostOrigin: string;
  theme: 'light' | 'dark';
  /** The host's active semantic colors as MCP Apps style variables, so the App can match the Po theme. */
  styleVariables?: Partial<Record<string, string>>;
  locale: string;
  device: 'mobile' | 'desktop';
  hover?: boolean;
  touch?: boolean;
  request(method: string, input: Record<string, unknown>): Promise<unknown>;
  openLink(url: unknown): Promise<Record<string, never>>;
  resize(height: number): void;
  ready(): void;
  fail(message: string): void;
  close(): void;
  saveState(state: unknown): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The MCP App could not complete this request';
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid App request');
  return value as Record<string, unknown>;
}

/** Connect a sandbox relay. The caller owns the lease and closes it on unmount. */
export function connectMcpAppFrame(
  frame: HTMLIFrameElement,
  options: McpAppFrameOptions,
): { setTheme(theme: 'light' | 'dark', styleVariables?: Partial<Record<string, string>>): void; dispose(): void } {
  if (frame.contentWindow === null) throw new Error('MCP App frame is not mounted');
  const { data } = options;
  let live = true;
  let bridge: AppBridge | undefined;
  const channels = new MessageChannel();
  const request = (method: string, input: Record<string, unknown>) => {
    if (!live) return Effect.runPromise(Effect.fail(new McpAppClosedError({ message: 'MCP App is closed' })));
    return options.request(method, input);
  };
  const resize = (value: unknown): void => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      options.resize(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(value))));
    }
  };
  const fail = (error: unknown): void => {
    if (!live) return;
    options.fail(errorText(error));
    live = false;
    frame.srcdoc = '';
    void requestCloseLease().catch((closeError: unknown) => {
      options.fail(`${errorText(error)}. Closing the App lease failed: ${errorText(closeError)}`);
    });
  };
  const requestCloseLease = (): Promise<unknown> => options.request('close', {});
  const timeout = setTimeout(() => fail(new Error('MCP App initialization timed out')), OPEN_TIMEOUT);
  const markReady = (): void => {
    if (!live) return;
    clearTimeout(timeout);
    options.ready();
  };
  const callTool = async (name: unknown, args: unknown): Promise<CallToolResult> => {
    if (data.readOnly) throw new Error('Enable interactions in the conversation before calling tools');
    if (typeof name !== 'string') throw new Error('Invalid App tool name');
    const result = await request('callTool', { name, arguments: object(args ?? {}) });
    return result as CallToolResult;
  };
  const persist = async (state: unknown): Promise<Record<string, never>> => {
    await request('setState', { state });
    options.saveState(state);
    return {};
  };
  const followUp = async (prompt: unknown): Promise<Record<string, never>> => {
    if (data.readOnly) throw new Error('Enable interactions in the conversation before sending a follow-up');
    if (typeof prompt !== 'string') throw new Error('Invalid App follow-up');
    await request('followUp', { prompt });
    return {};
  };
  const close = async (): Promise<Record<string, never>> => {
    await request('close', {});
    options.close();
    return {};
  };
  const theme = options.theme;
  let activeTheme = theme;
  const globals = {
    toolInput: data.args,
    toolOutput: data.result.structuredContent ?? null,
    toolResponseMetadata: data.result._meta ?? {},
    widgetState: options.savedState,
    theme,
    locale: options.locale,
    displayMode: 'inline' as const,
    maxHeight: MAX_HEIGHT,
    safeArea: { insets: { top: 0, right: 0, bottom: 0, left: 0 } },
    userAgent: {
      device: { type: options.device },
      capabilities: { hover: options.hover ?? false, touch: options.touch ?? false },
    },
  };
  try {
    const policy = mcpAppCsp(data.resourceMeta, options.hostOrigin);
    if (data.protocol === 'mcp') {
      bridge = new AppBridge(
        null,
        { name: 'Po', version: '1' },
        {
          ...(data.readOnly ? {} : { serverTools: {}, message: { text: {} } }),
          openLinks: {},
        },
        {
          hostContext: {
            theme,
            ...(options.styleVariables ? { styles: { variables: options.styleVariables as McpUiStyles } } : {}),
            locale: options.locale,
            displayMode: 'inline',
            availableDisplayModes: ['inline'],
            toolInfo: { id: options.toolCallId, tool: data.tool },
          },
        },
      );
      bridge.oncalltool = ({ name, arguments: args }) => callTool(name, args);
      bridge.onmessage = async ({ content }) => {
        if (content.some((block) => block.type !== 'text')) throw new Error('Only text follow-ups are supported');
        return followUp(content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'));
      };
      bridge.onopenlink = ({ url }) => options.openLink(url);
      bridge.onsizechange = ({ height: next }) => resize(next);
      bridge.onrequestdisplaymode = async () => ({ mode: 'inline' });
      bridge.onrequestteardown = () => {
        void close().catch(fail);
      };
      bridge.oninitialized = () => {
        void (async () => {
          await bridge!.sendToolInput({ arguments: data.args });
          await bridge!.sendToolResult(data.result as CallToolResult);
          markReady();
        })().catch(fail);
      };
      void bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow)).catch(fail);
    }
    channels.port1.onmessage = (event: MessageEvent<unknown>) => {
      if (!live) return;
      const message = event.data as { type?: string; data?: unknown };
      if (message?.type === 'revoked') {
        fail(new Error('MCP App navigation was blocked; reopen it to continue'));
        return;
      }
      if (message?.type !== 'legacy') return;
      const legacy = message.data as { channel?: string; id?: number; method?: string; input?: unknown } | null;
      if (legacy?.channel !== LEGACY_CHANNEL) return;
      void (async () => {
        const input = object(legacy.input ?? {});
        switch (legacy.method) {
          case 'initialized': {
            markReady();
            // A theme change while the App document loaded reached no listener; this one runs after it.
            const loadedTheme = activeTheme;
            if (loadedTheme !== theme)
              channels.port1.postMessage({ channel: LEGACY_CHANNEL, globals: { theme: loadedTheme } });
            return {};
          }
          case 'height':
            resize(input.height);
            return {};
          case 'callTool':
            return callTool(input.name, input.arguments);
          case 'setState':
            return persist(input.state);
          case 'followUp':
            return followUp(input.prompt);
          case 'openLink':
            return options.openLink(input.url);
          case 'close':
            return close();
          default:
            throw new Error('Unsupported ChatGPT widget method');
        }
      })().then(
        (result) => {
          if (!live || legacy.id === undefined) return;
          // A widget's own call returns its result; replacing the rendered tool's output corrupts widgets that persist it.
          const returned =
            legacy.method === 'callTool' && data.protocol === 'openai' ? (result as CallToolResult) : undefined;
          channels.port1.postMessage({
            channel: LEGACY_CHANNEL,
            id: legacy.id,
            result,
            ...(returned === undefined
              ? {}
              : {
                  globals: {
                    toolOutput: returned.structuredContent ?? null,
                    toolResponseMetadata: returned._meta ?? {},
                  },
                }),
          });
        },
        (error: unknown) => {
          if (!live || legacy.id === undefined) return;
          channels.port1.postMessage({ channel: LEGACY_CHANNEL, id: legacy.id, error: errorText(error) });
        },
      );
    };
    channels.port1.start();
    const load = (): void => {
      frame.contentWindow?.postMessage(
        {
          html: mcpAppDocument(data.html, policy, mcpOpenAiScript(globals), theme),
          policy,
          protocol: data.protocol,
        },
        '*',
        [channels.port2],
      );
    };
    frame.addEventListener('load', load, { once: true });
    frame.srcdoc = mcpAppRelayHtml(policy, theme);
    const setTheme = (nextTheme: 'light' | 'dark', styleVariables?: Partial<Record<string, string>>): void => {
      activeTheme = nextTheme;
      bridge?.setHostContext({
        theme: nextTheme,
        ...(styleVariables ? { styles: { variables: styleVariables as McpUiStyles } } : {}),
      });
      channels.port1.postMessage({ channel: LEGACY_CHANNEL, globals: { theme: nextTheme } });
    };
    return {
      setTheme,
      dispose: () => {
        live = false;
        clearTimeout(timeout);
        frame.removeEventListener('load', load);
        channels.port1.close();
        channels.port2.close();
        if (bridge !== undefined) void bridge.close().catch((error: unknown) => options.fail(errorText(error)));
        frame.srcdoc = '';
      },
    };
  } catch (error) {
    fail(error);
    return {
      setTheme: () => {},
      dispose: () => {
        clearTimeout(timeout);
        channels.port1.close();
        channels.port2.close();
      },
    };
  }
}
