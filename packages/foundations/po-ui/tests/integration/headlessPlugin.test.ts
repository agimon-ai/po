import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { createToolsCommand } from '../../src/extensions/workspaces/sessions/(backend)/_lib/sessionInventory';

const spans: Tracer.Span[] = [];
const flush = vi.fn(async () => undefined);
const telemetry = {
  tracer: Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  }),
  logger: Logger.make(() => undefined),
  endpointSource: 'none' as const,
  flush,
};

describe('UI headless inventory', () => {
  it('reports sorted unique tool names through the command, and contributes no prompt section', async () => {
    let resource: PoHeadlessResource | undefined;
    let command: PoHeadlessCommand | undefined;
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const registration = () => {
      const dispose = vi.fn();
      disposers.push(dispose);
      return { dispose };
    };
    const tools: PoHeadlessTool[] = [];
    const host = {
      assertActive: vi.fn(),
      forOwner: () => host,
      registerTool: (tool: PoHeadlessTool) => {
        tools.push(tool);
        return registration();
      },
      registerResource: (registered: PoHeadlessResource) => {
        resource = registered;
        return registration();
      },
      registerCommand: (registered: PoHeadlessCommand) => {
        command = registered;
        return registration();
      },
    } as unknown as PoHeadlessHostService;
    // Host-scoped contracts bind on the host level; the plugin mounts on the session below it.
    const hostScope = await PoServerScope.open('host');
    await hostScope.serve({
      host: { scope: 'host' } as PoServerHostService,
      platform: { ...createNodePlatform(), telemetry },
    });
    const scope = await PoServerScope.open('session', hostScope);
    await scope.bind(PoHeadlessHost, host);
    await scope.install([serverPlugin]);
    const close = () => scope.uninstall([serverPlugin.name]);
    // Inventory is observed from the transcript, so it is not the tool surface the
    // current selection exposes. As a context resource it contradicted the prompt's
    // own `Available tools:` block, so it is a command only.
    expect(resource).toBeUndefined();
    // The builtin file tools moved to @agimon-ai/po-builtin-tools.
    expect(tools).toEqual([]);
    if (!command) throw new Error('UI headless registrations were not created');
    const notify = vi.fn();
    const history = [
      {
        message: {
          content: [
            { type: 'toolCall', name: 'write' },
            { type: 'toolCall', name: 'read' },
          ],
        },
      },
      { message: { content: [{ type: 'toolCall', name: 'write' }] } },
      { message: 'ignored' },
    ];
    const entries = vi.fn(() => {
      throw new Error('Inventory must stream history');
    });
    const entriesNewestFirst = vi.fn(async function* () {
      yield* history.toReversed();
    });
    const execution = {
      client: { notify },
      session: { entries, entriesNewestFirst },
    } as unknown as PoHeadlessExecutionContext;

    await command.execute('', execution);
    expect(notify).toHaveBeenCalledWith({
      title: 'Po tools',
      body: 'read\nwrite',
      level: 'info',
      localization: { title: { key: 'ui.notification.tools', fallback: 'Po tools' } },
    });
    expect(entries).not.toHaveBeenCalled();

    const operation = spans.findLast((span) => span.name === 'po_ui.tools');
    expect(operation?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect([...operation!.attributes]).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
    const failure = new Error('private client failure');
    notify.mockRejectedValueOnce(failure);
    await expect(command.execute('', execution)).rejects.toBe(failure);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(spans.findLast((span) => span.name === 'po_ui.tools')?.status).toMatchObject({
      _tag: 'Ended',
      exit: { _tag: 'Success', value: undefined },
    });

    const partial = new Error('transcript interrupted');
    entriesNewestFirst.mockImplementationOnce(async function* () {
      yield history[0]!;
      throw partial;
    });
    await expect(command.execute('', execution)).rejects.toBe(partial);
    expect(notify).toHaveBeenCalledTimes(2);

    await close?.();
    await scope.dispose();
    await hostScope.dispose();
    expect(disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });
});

it('renders notification title and empty state in the session language before delivery', async () => {
  let locale = 'zh-CN';
  const catalogs = {
    'zh-CN': {
      'ui.command.toolsDescription': '显示此无头会话中使用过的工具。暂不支持 TUI 渲染。',
      'ui.notification.tools': 'Po 工具',
      'ui.notification.noTools': '（此会话尚未记录工具调用）',
    },
  };
  const command = createToolsCommand((key, fallback) => translateMessage(catalogs, locale, key, fallback));
  expect(command.name).toBe('tools');
  expect(command.description).toBe(catalogs['zh-CN']['ui.command.toolsDescription']);
  const notify = vi.fn();
  const execution = {
    client: { notify },
    session: { entriesNewestFirst: async function* () {} },
  } as unknown as PoHeadlessExecutionContext;
  await Effect.runPromise(command.execute(execution));
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: 'Po 工具', body: '（此会话尚未记录工具调用）' }),
  );
  locale = 'en';
  await Effect.runPromise(command.execute(execution));
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: 'Po tools', body: '(no tool calls recorded in this session)' }),
  );
});
