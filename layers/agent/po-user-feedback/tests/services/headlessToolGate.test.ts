import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerBundleEntry,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import hostRoot from '../../src/extensions/(backend)/root.server';
import { createAskUserHeadlessTool } from '../../src/extensions/workspaces/sessions/(backend)/_tools/askUserHeadless';
import helpResource from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-user-feedback.server';
import nativeRoot from '../../src/extensions/workspaces/sessions/(backend)/root.server';

const candidate: PoServerBundleEntry = {
  packageName: '@agimon-ai/po-user-feedback',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'test', layer: 'default' }],
};

const questions = {
  questions: [
    {
      header: 'Proceed',
      question: 'Continue?',
      options: [
        { label: 'Continue', description: 'Proceed' },
        { label: 'Stop', description: 'Stop here' },
      ],
      multiSelect: false,
    },
  ],
};

describe('headless autonomous Voice question gate', () => {
  it.each([{ modes: [] }, { modes: ['workflow'] }, { modes: ['workflow', 'plan', 'computer-use', 'author'] }])(
    'keeps questions available outside autonomous Voice ($modes)',
    async ({ modes }) => {
      // A tree of one, as hub-less hosts open the session scope.
      const scope = await PoServerScope.open('session');
      const request = vi.fn(async () => 'Continue');
      let tools: readonly PoHeadlessTool[] = [];
      await scope.serve({
        host: {
          scope: 'session',
          context: { onNotice: vi.fn() },
          registerApi: () => ({ mounted: true, dispose() {} }),
          registerChannel: () => ({ mounted: true, dispose() {} }),
          registerMethod: () => ({ mounted: true, dispose() {} }),
          mounted: () => [],
          mountedChannels: () => [],
        } as unknown as PoServerHostService,
        platform: createNodePlatform(),
      });
      const host = new HeadlessHost(scope, {
        candidates: [candidate],
        selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: modes } },
        context: (selection) =>
          ({
            cwd: process.cwd(),
            repoRoot: process.cwd(),
            sessionId: 'question-gate',
            environment: {},
            selection,
            client: { request, notify: vi.fn(), setStatus: vi.fn() },
            session: { entries: () => [], appendCustomEntry: vi.fn() },
            shutdown: vi.fn(),
          }) as unknown as PoHeadlessExecutionContext,
        applyTools: (next) => {
          tools = next;
        },
        applyResources: () => undefined,
      });
      await scope.bind(PoHeadlessHost, host);
      await scope.install([{ declaration: candidate, plugin: serverPlugin }]);
      host.setAvailableSources([candidate.packageName]);
      try {
        await host.select({});
        const question = tools.find(({ name }) => name === 'ask_user_question')!;
        expect(question).toBeDefined();
        await host.changeSelection({ axis: 'state', key: 'mode', values: [...modes, PO_VOICE_AUTO_MODE_ID] });
        expect(tools.map(({ name }) => name)).not.toContain('ask_user_question');
        expect(
          host
            .getContextInventory()
            .sources.flatMap(({ tools }) => tools)
            .find(({ name }) => name === 'ask_user_question')?.active,
        ).toBe(false);
        await expect(question.execute('stale', questions, undefined, undefined, host.context)).rejects.toThrow(
          'no longer active',
        );
        expect(request).not.toHaveBeenCalled();
        await host.changeSelection({ axis: 'state', key: 'mode', values: modes });
        const restored = tools.find(({ name }) => name === 'ask_user_question')!;
        expect(restored).toBeDefined();
        await restored.execute('restored', questions, undefined, undefined, host.context);
        expect(request).toHaveBeenCalled();
      } finally {
        await host.close();
        await scope.dispose();
      }
    },
  );
});

it('is main-agent-only, since nobody can answer a subagent', () => {
  expect(createAskUserHeadlessTool().mainAgentOnly).toBe(true);
});

describe('native question lifetime', () => {
  it('cancels a pending client request, drains presenters and prevents post-dispose requests', async () => {
    const serverScope = await PoServerScope.open('session');
    const agent = {
      context: { sessionId: 's', session: {} },
      registerHook: () => ({ dispose() {} }),
      subscribeSelection: () => () => undefined,
    } as unknown as PoHeadlessHostService;
    const services = Context.make(PoHeadlessHost, agent).pipe(
      Context.add(PO_SERVER_HOST_CONTRACT, { context: { onNotice: vi.fn() } } as unknown as PoServerHostService),
      Context.add(PO_SERVER_SCOPE_CONTRACT, serverScope.service()),
      Context.add(hostRoot.tag, undefined),
      Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
    );
    const lifetime = Effect.runSync(Scope.make());
    const built = await Effect.runPromise(
      Layer.buildWithScope(nativeRoot.layer, lifetime).pipe(Effect.provideContext(services)),
    );
    const tool = createAskUserHeadlessTool(Context.get(built, nativeRoot.tag).coordinator);
    const request = vi.fn(
      (_request, signal?: AbortSignal) =>
        new Promise<string | undefined>((resolve) => {
          signal?.addEventListener('abort', () => resolve('Type something.'), { once: true });
        }),
    );
    const execution = { client: { request } } as unknown as PoHeadlessExecutionContext;
    const running = tool.execute('active', questions, undefined, undefined, execution);
    expect(request).toHaveBeenCalledTimes(1);
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    expect((await running).details).toMatchObject({ cancelled: true });
    const stale = await tool.execute('stale', questions, undefined, undefined, execution);
    expect(stale.details).toMatchObject({ cancelled: true });
    expect(request).toHaveBeenCalledTimes(1);
    await serverScope.dispose();
  });

  it('publishes the readable native Help skill', async () => {
    const resolved = await Effect.runPromise(
      Effect.provideService(helpResource.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
    );
    expect(resolved).toMatchObject({ name: 'help-how-to-user-feedback', kind: 'skill' });
    expect(await resolved.read()).toContain('help-how-to-user-feedback');
  });
});

it('marks select and free-text requests as feedback', async () => {
  const request = vi.fn().mockResolvedValueOnce('Type something.').mockResolvedValueOnce('Custom answer');
  const tool = createAskUserHeadlessTool();
  await tool.execute('feedback', questions, undefined, undefined, {
    client: { request },
  } as unknown as PoHeadlessExecutionContext);
  expect(request).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ kind: 'select', purpose: 'feedback' }),
    expect.any(AbortSignal),
  );
  expect(request).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ kind: 'input', purpose: 'feedback' }),
    expect.any(AbortSignal),
  );
});

it.each(['en', 'zh-CN'])('translates fallback questionnaire chrome, not answer values (%s)', async (locale) => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMessage(
      {
        'zh-CN': {
          'userFeedback.prompt.next': '下一步',
          'userFeedback.prompt.typeSomething': '输入内容。',
          'userFeedback.prompt.typeAnswer': '输入你的回答',
          'userFeedback.prompt.chooseThenNext': '{question}（选择选项，然后点下一步）',
        },
      },
      locale,
      key,
      fallback,
      vars,
    );
  const params = { questions: [{ ...questions.questions[0]!, multiSelect: true }] };
  const request = vi.fn().mockResolvedValueOnce('Type something.').mockResolvedValueOnce('Exact answer');
  const result = await createAskUserHeadlessTool(undefined, t).execute('localized', params, undefined, undefined, {
    client: { request },
  } as unknown as PoHeadlessExecutionContext);
  const first = request.mock.calls[0]![0];
  expect(first.options.slice(-2)).toEqual([
    { label: locale === 'zh-CN' ? '输入内容。' : 'Type something.', value: 'Type something.' },
    { label: locale === 'zh-CN' ? '下一步' : 'Next', value: 'Next' },
  ]);
  expect(first.title).toBe(
    locale === 'zh-CN' ? 'Continue?（选择选项，然后点下一步）' : 'Continue? (choose options, then Next)',
  );
  expect(request.mock.calls[1]![0].message).toBe(locale === 'zh-CN' ? '输入你的回答' : 'Type your answer');
  expect(result.details).toMatchObject({ answers: [{ question: 'Continue?', answer: 'Exact answer' }] });
});
