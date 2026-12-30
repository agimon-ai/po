import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import configServerPlugin from '@agimon-ai/po-config/extensions/server';
import { PO_APPROVAL_CONTRACT, type PoApprovalExecutor, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { defineRoot, defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT, type LoadedServerPackage } from '@agimon-ai/po-core/serverPlugin';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import modeServerPlugin from '@agimon-ai/po-mode/extensions/server';
import {
  createAssistantMessageEventStream,
  type Models,
  type AssistantMessage,
  type Model,
  type Api,
} from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { it, expect, vi, onTestFinished } from 'vitest';

import compact from '../../../../foundations/po-autocompact/dist/extensions/server.mjs';
import goal from '../../../../modes/po-goal/dist/extensions/server.mjs';
import plan from '../../../../modes/po-plan/dist/extensions/server.mjs';

it('checkpoints a composed Plan switch and releases protection only after approved replay', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-switch-plan-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, '.po'));
  fs.writeFileSync(
    path.join(root, '.po/config.yaml'),
    'modes:\n  planning:\n    main:\n      model: test-provider/planner\n      thinking: high\n',
  );
  // Only the human decision is simulated. The host resolves the pin and registers its own replay executor.
  let approve: PoApprovalExecutor | undefined;
  const submit = vi.fn(async (_input: PoApprovalRequest) => ({ id: 'decision-1' }));
  const approval = defineEffectServerPlugin({
    name: '@test/approval',
    session: {
      contributions: {},
      roots: [
        defineRoot(
          Effect.gen(function* () {
            const scope = yield* PO_SERVER_SCOPE_CONTRACT;
            yield* Effect.promise(() =>
              scope.provide(PO_APPROVAL_CONTRACT, {
                submit,
                registerExecutor(kind, run) {
                  if (kind === 'tool') approve = run;
                  return () => {};
                },
              }),
            );
          }),
          { inject: [PO_SERVER_SCOPE_CONTRACT], publishes: [PO_APPROVAL_CONTRACT] },
        ),
      ],
    },
  });
  const packages: LoadedServerPackage[] = [configServerPlugin, modeServerPlugin, approval, compact, plan, goal].map(
    (plugin) => ({
      plugin,
      retained: true,
      initiallyEligible: true,
      declaration: {
        packageName: plugin.name,
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'copilot', layer: 'default' }],
      },
    }),
  );
  // Hold the foreground turn and exit summary independently.
  let finishTurn: (() => void) | undefined;
  let release!: () => void;
  const summary = new Promise<void>((resolve) => {
    release = resolve;
  });

  const model: Model<Api> = {
    id: 'test',
    name: 'Test',
    api: 'test-api',
    provider: 'test-provider',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    // The ordinary 50% checkpoint must not race the switch-specific allowance.
    contextWindow: 200_000,
    maxTokens: 128,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const planner: Model<Api> = { ...model, id: 'planner', reasoning: true };
  const chat: Model<Api> = { ...model, reasoning: true };
  const response = (selected: Model<Api>, text: string): AssistantMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: selected.api,
    model: selected.id,
    provider: selected.provider,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  let initial = true;
  const streamSimple = vi.fn<Models['streamSimple']>((selected) => {
    const stream = createAssistantMessageEventStream();
    // Exercise both checkpoint gates above the 40k switch message threshold and below 50% autocompact.
    const message = response(selected, 'Offline answer ' + 'x'.repeat(180_000));
    message.usage = { ...message.usage, input: 45_000, totalTokens: 45_001 };
    stream.push({ type: 'start', partial: message });
    const finish = () => stream.push({ type: 'done', reason: 'stop', message });
    if (initial) {
      initial = false;
      finishTurn = finish;
    } else finish();
    return stream;
  });
  const complete = vi.fn<Models['complete']>(async (selected) => {
    if (selected.id === 'planner') await summary;
    return response(
      selected,
      '## Goal\nPlan\n## Constraints & Preferences\nNone\n## Progress\n### Done\nPrior request\n### In Progress\nReview\n### Blocked\nNone\n## Key Decisions\nNone\n## Next Steps\nVerify\n## Critical Context\nOffline',
    );
  });
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    hasConfiguredAuth: () => true,
    registerProvider: vi.fn(),
    getModel: (_provider: string, id: string) => (id === 'planner' ? planner : chat),
    getModels: () => [chat, planner],
    getAvailable: async () => [chat, planner],
    streamSimple,
    complete,
  } as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
  const shared = {
    platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions'), homeDirectory: root }),
    cwd: root,
    sessionId: 'switch-plan',
    environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
  };
  const session = await createHeadlessSessionHost({
    ...shared,
    repoRoot: root,
    sessionName: 'Test',
    piExtensions: false,
    launch: { provider: chat.provider, model: chat.id },
    candidates: packages.map((p) => p.declaration),
    selection: { preset: 'copilot', activeLayers: [], domains: [], state: { mode: [] } },
  });
  onTestFinished(() => session.dispose());
  session.onPresentationFrame((frame) => {
    if (frame.type === 'extension_ui_request' && frame.method === 'select')
      session.respondToExtensionUi({ type: 'extension_ui_response', id: frame.id, value: 'Normal' });
  });
  const apis = await serveSessionApis({
    ...shared,
    hubToken: 'test',
    apis: [],
    packages,
    directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
    preparePackages: async (scope) => {
      for (const { declaration, plugin } of packages) scope.admitStaticParticipant(declaration, plugin);
      await session.preparePackages(scope);
    },
    activatePackages: session.activatePackages,
    canDispatch: session.canDispatch,
    onNotice: console.warn,
  });
  onTestFinished(() => apis.close());
  const runtime = session.runtime;
  onTestFinished(() => {
    finishTurn?.();
    release();
  });
  const coordinator = runtime.settingsSwitch!;
  expect(coordinator).toBeDefined();
  const requests = vi.spyOn(coordinator, 'request');
  const applying = vi.spyOn(coordinator, 'isApplying');
  const phases: string[] = [];
  coordinator.subscribe((s) => phases.push(s.phase));
  const modes = () => session.host!.context.selection.state?.['mode'];
  const turn = runtime.prompt('Prior request');
  await vi.waitFor(() => expect(finishTurn).toBeDefined());
  await runtime.prompt('/mode plan activate');
  expect(coordinator.current()?.phase).toBe('waiting');
  expect(modes()).not.toContain('plan');
  expect(complete).not.toHaveBeenCalled();
  finishTurn!();
  finishTurn = undefined;
  await turn;
  await vi.waitFor(() => expect(coordinator.current()).toMatchObject({ phase: 'complete' }), { timeout: 3000 });
  expect(modes()).toContain('plan');
  expect((await runtime.readState()).model).toMatchObject({ id: 'planner' });
  await runtime.prompt('Prepare a plan');
  const markdown = '# Approved offline plan';
  const invoke = (name: string, args: Record<string, string>) =>
    session.toolSurface.invokeTool({ revision: session.toolSurface.readSurface().revision, name, arguments: args });
  expect(await invoke('write_plan', { markdown })).toMatchObject({ details: { written: true } });
  expect(await invoke('complete_plan', {})).toMatchObject({ details: { approvalId: 'decision-1' } });
  expect(submit).toHaveBeenCalledOnce();
  expect(requests).toHaveBeenCalledOnce();
  const { input, operation } = submit.mock.calls[0]![0];
  const revision = createHash('sha256')
    .update(markdown + '\n')
    .digest('hex');
  expect(input).toMatchObject({ review: { revision } });
  expect(phases).toEqual(['waiting', 'compacting', 'applying', 'complete']);
  phases.length = 0;
  applying.mockClear();
  expect(complete).toHaveBeenCalledOnce();
  const result = await approve!({ approvalId: 'decision-1', operation, input }, new AbortController().signal);
  expect(result).toMatchObject({ details: { status: 'accepted' } });
  await vi.waitFor(() => expect(coordinator.current()).toMatchObject({ phase: 'compacting' }));
  expect(modes()).toContain('plan');
  expect((await runtime.readState()).model).toMatchObject({ id: 'planner' });
  await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
  expect((await runtime.readEntries()).entries).not.toContainEqual(
    expect.objectContaining({ customType: 'plan-review' }),
  );
  expect(complete.mock.calls.map(([model]) => model.id)).toEqual(['test', 'planner']);
  expect(streamSimple).toHaveBeenCalledTimes(2);
  release();
  await vi.waitFor(() => expect(coordinator.current()).toMatchObject({ phase: 'complete' }), { timeout: 3000 });
  expect(phases).toEqual(['waiting', 'compacting', 'applying', 'complete']);
  // Both model restoration and Goal selection must stay inside the original switch application.
  expect(applying).toHaveReturnedWith(true);
  expect(requests).toHaveBeenCalledTimes(2);
  expect(requests.mock.calls[1]![0].approvedPlan).toMatchObject({ sha256: revision });
  expect(modes()).not.toContain('plan');
  expect(modes()).toContain('goal');
  expect((await runtime.readState()).model).toMatchObject({ id: 'test' });
  const entries = (await runtime.readEntries()).entries;
  expect(complete).toHaveBeenCalledTimes(2);
  const sequence = entries.map((entry) => (entry.type === 'custom' ? entry.customType : entry.type));
  expect(sequence.filter((type) => type === 'compaction')).toHaveLength(2);
  const receipt = sequence.indexOf('plan-review');
  expect(receipt).toBeGreaterThan(sequence.lastIndexOf('compaction'));
  expect(entries[receipt]).toMatchObject({
    data: { decision: 'exit', approvalId: 'decision-1', sessionId: shared.sessionId, revision },
  });
  expect(entries[receipt + 1]).toMatchObject({ customType: 'plan-document', data: null });
  expect(sequence.indexOf('goal-state')).toBeGreaterThan(receipt + 1);
  expect(entries[sequence.indexOf('goal-state')]).toMatchObject({
    data: { goal: { text: expect.stringContaining(revision) } },
  });
});
