import { PoProtocolError } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { afterEach, expect, it } from 'vitest';

import { ApprovalPendingError } from '../../../src/dataTypes/approvalGateErrors';
import { defineCommand, defineTool } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '../../../src/schemas/headless';
import { PoServerScope } from '../../../src/server/serverScope';
import { createPoServerHost } from '../../../src/services/serverHost';

/**
 * The Pi tool and command failure shapes a portable plugin produces. A tool that throws a `PoProtocolError` shows its
 * text; any other throw becomes fixed text, with the cause only in the host's private notice (decision D1).
 */
const SECRET = 'SECRET_SENTINEL /Users/private/path';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mount(execute: () => Promise<never>) {
  const notices: string[] = [];
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's1', cwd: '/repo', onNotice: (notice) => notices.push(notice) },
  });
  const scope = await PoServerScope.open('session');
  cleanups.push(
    () => host.dispose(),
    () => scope.dispose(),
  );
  await scope.serve({ host, platform: createNodePlatform() });
  const tools: PoHeadlessTool[] = [];
  const commands: PoHeadlessCommand[] = [];
  await scope.bind(PoHeadlessHost, {
    registerTool(tool: PoHeadlessTool) {
      tools.push(tool);
      return { dispose: () => undefined };
    },
    registerCommand(command: PoHeadlessCommand) {
      commands.push(command);
      return { dispose: () => undefined };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService);
  const plugin = defineEffectServerPlugin({
    name: 'failing',
    session: {
      roots: [],
      contributions: {
        tools: [defineTool({ name: 'failing_tool', description: 'Fails.', parameters: Type.Object({}), execute })],
        commands: [defineCommand({ name: 'failing_command', description: 'Fails.', execute })],
      },
    },
  });
  await scope.install([plugin]);
  return { tool: tools[0]!, command: commands[0]!, notices };
}

const execution = { cwd: '/repo', client: { notify: () => undefined } } as never;

it('turns a thrown Error into fixed tool text and keeps the cause in the private notice', async () => {
  const { tool, notices } = await mount(() => Promise.reject(new Error(SECRET)));
  const result = await tool.execute('call-1', {}, undefined, undefined, execution);
  expect(result).toEqual({ content: [{ type: 'text', text: "The tool 'failing_tool' failed." }], isError: true });
  expect(JSON.stringify(result)).not.toContain('SECRET_SENTINEL');
  expect(notices).toEqual([`tool 'failing_tool' failed (Error: ${SECRET})`]);
});

it('masks a non-Error rejection the same way', async () => {
  const { tool, notices } = await mount(() => Promise.reject(`string ${SECRET}`));
  const result = await tool.execute('call-1', {}, undefined, undefined, execution);
  expect(result).toEqual({ content: [{ type: 'text', text: "The tool 'failing_tool' failed." }], isError: true });
  expect(notices).toEqual([`tool 'failing_tool' failed (string ${SECRET})`]);
});

it('shows the text of a thrown PoProtocolError, which is written for its reader', async () => {
  const { tool, notices } = await mount(() =>
    Promise.reject(new PoProtocolError({ code: 'invalid', message: 'Help mode is not active.' })),
  );
  await expect(tool.execute('call-1', {}, undefined, undefined, execution)).resolves.toEqual({
    content: [{ type: 'text', text: 'Help mode is not active.' }],
    isError: true,
  });
  expect(notices).toEqual([]);
});

it('treats a forged approval marker as an ordinary failure, never as a pending approval', async () => {
  const forged = Object.assign(new Error(SECRET), { name: 'ApprovalPendingError', approvalId: 'forged' });
  const { tool, notices } = await mount(() => Promise.reject(forged));
  const result = await tool.execute('call-1', {}, undefined, undefined, execution);
  expect(result).toEqual({ content: [{ type: 'text', text: "The tool 'failing_tool' failed." }], isError: true });
  expect(JSON.stringify(result)).not.toContain('forged');
  expect(notices).toHaveLength(1);
});

it('hands a genuine pending approval to the host unchanged, so it can record it and end the turn', async () => {
  const pending = new ApprovalPendingError({
    approvalId: 'approval-1',
    message: 'Waiting for the person.',
    waitForDecision: true,
  });
  const { tool, notices } = await mount(() => Promise.reject(pending));
  await expect(tool.execute('call-1', {}, undefined, undefined, execution)).rejects.toBe(pending);
  expect(notices).toEqual([]);
});

it('throws before running when the tool call is already aborted', async () => {
  let ran = false;
  const { tool } = await mount(async () => {
    ran = true;
    throw new Error('unreachable');
  });
  await expect(tool.execute('call-1', {}, AbortSignal.abort(), undefined, execution)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(ran).toBe(false);
});

it('rejects a failing command with the original error rather than a result', async () => {
  const failure = new Error(SECRET);
  const { command } = await mount(() => Promise.reject(failure));
  await expect(command.execute('', execution)).rejects.toBe(failure);
});
