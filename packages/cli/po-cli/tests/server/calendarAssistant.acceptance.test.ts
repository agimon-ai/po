import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CalendarEvent, CalendarOccurrence } from '@agimon-ai/po-calendar';
import { serverPlugin as calendar } from '@agimon-ai/po-calendar/extensions/server';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { inlineProfile } from '@agimon-ai/po-config/profiles';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { PO_APPROVAL_WAIT_CONTRACT, PO_FEEDBACK_WAIT_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import type { LoadedServerPackage } from '@agimon-ai/po-core/serverPlugin';
import { serverPlugin as database } from '@agimon-ai/po-db/extensions/server';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { createProfileRuntime, PROFILE_RUNTIME_CONTRACT } from '@agimon-ai/po-profile';
import { serverPlugin as wake } from '@agimon-ai/po-wake/extensions/server';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import calendarMigrations from '../../../../../layers/automation/po-calendar/dist/extensions/migrations.sqlite.mjs';
import calendarModels from '../../../../../layers/automation/po-calendar/dist/extensions/models.sqlite.mjs';
import wakeMigrations from '../../../../foundations/po-wake/dist/extensions/migrations.sqlite.mjs';
import wakeModels from '../../../../foundations/po-wake/dist/extensions/models.sqlite.mjs';
import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

it('creates an assistant, nudges it once, runs its delayed self-event, then reopens and deletes it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'po-calendar-bot-'));
  const workspaceId = 'workspace';
  const sessionId = 'fixture-bot';
  const ordinaryId = 'fixture-ordinary';
  const pathFor = (id: string) => `/api/workspaces/${workspaceId}/sessions/${id}`;
  const sessionPath = pathFor(sessionId);
  const eventsPath = '/api/plugins/calendar/events';
  const profile = inlineProfile({
    name: 'fixture',
    source: 'acceptance',
    files: { 'SOUL.md': 'Fixture bot.' },
    preset: 'fixture',
    domains: [],
    wake: { period: '2h', prompt: 'Check the fixture routine.' },
  });
  const target = { kind: 'existingSession', sessionId };
  const schedule = { kind: 'interval', seconds: 3600, randomDelaySeconds: 1 };
  const prompt = 'Run the fixture routine.';
  const model: Model<Api> = {
    id: 'fixture',
    name: 'Fixture',
    api: 'test-api',
    provider: 'test-provider',
    baseUrl: 'http://fixture.invalid',
    reasoning: false,
    input: ['text'],
    contextWindow: 65_536,
    maxTokens: 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let mainTurns = 0;
  let evaluatorTurns = 0;
  const isWakeEvaluation = (context: Parameters<ModelRuntime['streamSimple']>[1]) => {
    const messages = context?.messages ?? [];
    return messages.some((msg) => {
      if (msg.role !== 'user') return false;
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
      return text.includes('## Private Read-Only Wake Evaluation');
    });
  };
  const streamSimple = vi.fn<ModelRuntime['streamSimple']>((_model, context) => {
    const evaluating = isWakeEvaluation(context);
    if (evaluating) {
      evaluatorTurns += 1;
    } else {
      mainTurns += 1;
    }
    // The same tool input must ask from an ordinary session (another session's target) and work for the assistant's nudge.
    const caller = evaluating ? undefined : mainTurns === 1 ? ordinaryId : mainTurns === 3 ? sessionId : undefined;
    const reason = caller ? 'toolUse' : 'stop';
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      content: evaluating
        ? [
            {
              type: 'text',
              text: JSON.stringify(
                evaluatorTurns >= 3
                  ? { shouldAct: false, action: null }
                  : {
                      shouldAct: true,
                      action: 'Check the fixture routine.',
                      thought: 'Checking the scheduled fixture routine.',
                    },
              ),
            },
          ]
        : caller
          ? [
              {
                type: 'toolCall',
                id: `schedule-${mainTurns}`,
                name: 'calendar_schedule',
                arguments: {
                  title: 'Fixture routine',
                  prompt,
                  schedule,
                  target,
                },
              },
            ]
          : [{ type: 'text', text: 'Done.' }],
      stopReason: reason,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason, message });
    return stream;
  });
  const schedulerNotices: string[] = [];
  const onNotice = (notice: string) => {
    schedulerNotices.push(notice);
  };
  const token = 'fixture-only';
  const environment = { HOME: home, PO_HOME: home, PI_CODING_AGENT_DIR: home };

  const calendarPackage: LoadedServerPackage = {
    plugin: calendar,
    declaration: {
      packageName: calendar.name,
      entry: './server.ts',
      module: './server.mjs',
      required: false,
      scopes: ['session'],
      owners: [{ preset: 'fixture', layer: 'default' }],
    },
  };
  // The assistant wake lives in po-wake; Calendar only supplies its standing events.
  const wakePackage: LoadedServerPackage = {
    plugin: wake,
    declaration: { ...calendarPackage.declaration, packageName: wake.name },
  };

  async function start(withCalendar = true, dormant = false) {
    const platform = {
      ...createNodePlatform({
        homeDirectory: home,
        temporaryDirectory: home,
        sessionsRoot: join(home, 'sessions'),
        historyOwnership: createHistoryOwnership(),
      }),
      // Direct plugin mounts skip the server bundle loader that supplies Wake migrations.
      dbMigrationSources: [
        { ownerPackage: wake.name, required: true, contributions: wakeMigrations, models: wakeModels },
        { ownerPackage: calendar.name, required: true, contributions: calendarMigrations, models: calendarModels },
      ],
    };
    const baseManager = createHeadlessSessionManager();
    const mounted = new Map<
      string,
      { api: Awaited<ReturnType<typeof serveSessionApis>>; profile: ReturnType<typeof createProfileRuntime> }
    >();
    const closeSession: typeof baseManager.closeSession = async (id, options) => {
      const session = mounted.get(id);
      mounted.delete(id);
      try {
        await baseManager.closeSession(id, options);
      } finally {
        try {
          await session?.api.close();
        } finally {
          await session?.profile.dispose();
        }
      }
    };
    const manager: typeof baseManager = {
      ...baseManager,
      async create(options) {
        const host = await baseManager.create(options);
        const runtime = createProfileRuntime({
          profileName: options.selection.profile,
          readBinding: () => undefined,
          readSettings: () => profile,
        });
        try {
          const api = await serveSessionApis({
            platform,
            cwd: home,
            homeDirectory: home,
            sessionId: options.sessionId,
            workspaceId,
            workspaceRoot: home,
            environment,
            directEvents: hub.directEvents,
            sessionService: hub.sessionService,
            apis: [],
            packages: withCalendar ? [wakePackage, calendarPackage] : [wakePackage],
            parentScope: await hub.sessionParentScope(workspaceId),
            startedBy: options.startedBy,
            async preparePackages(root) {
              await host.preparePackages(root);
              await root.bind(PROFILE_RUNTIME_CONTRACT, runtime);
              await root.bind(
                PO_MODEL_PROMPTS_CONTRACT,
                createModelPromptService({
                  layers: { read: async () => ({}), write: async () => undefined },
                  writable: false,
                }),
              );
            },
            activatePackages: host.activatePackages,
            canDispatch: host.canDispatch,
            onNotice,
          });
          mounted.set(options.sessionId, { api, profile: runtime });
          return host;
        } catch (error) {
          try {
            await closeSession(options.sessionId);
          } finally {
            await runtime.dispose();
          }
          throw error;
        }
      },
      closeSession,
      async close() {
        try {
          for (const id of mounted.keys()) await closeSession(id, { reason: 'host_shutdown' });
        } finally {
          await baseManager.close();
        }
      },
    };
    let catalogReady = false;
    const readyListeners = new Set<() => void>();
    const hub = createHeadlessHub({
      platform,
      manager,
      onNotice,
      dormantSessions: () => (catalogReady && dormant ? [{ sessionId, workspaceId, name: sessionId, bot: {} }] : []),
      onSessionsReady(listener) {
        if (catalogReady) listener();
        else readyListeners.add(listener);
        return () => readyListeners.delete(listener);
      },
      reviveSession: async (id) => {
        if (!dormant || id !== sessionId) throw new Error('Unexpected revival.');
        await open(id, true);
      },
      directoryReady: () => true,
    });
    const open = async (id: string, resume = false, startedBy?: PoSessionStarter) => {
      const opened = await hub.create({
        platform,
        repoRoot: home,
        cwd: home,
        sessionId: id,
        workspaceId,
        sessionName: id,
        resume,
        startedBy,
        environment,
        candidates: withCalendar ? [wakePackage.declaration, calendarPackage.declaration] : [wakePackage.declaration],
        piExtensions: false,
        onNotice,
        selection: {
          preset: profile.preset!,
          domains: profile.domains!,
          profile: profile.name,
          activeLayers: [],
          state: {},
        },
        modelDependencies: async () => ({
          agentDir: home,
          modelRuntime: await ModelRuntime.create({
            authPath: join(home, 'auth.json'),
            modelsPath: null,
            refreshOnCreate: false,
          }),
          projectContextFiles: [],
          resolveModel: async () => ({ model }),
        }),
        registerModelProviders: async (runtime) => {
          runtime.registerProvider(model.provider, {
            api: model.api,
            apiKey: 'synthetic-key',
            baseUrl: model.baseUrl,
            models: [model],
            streamSimple,
          });
        },
      });
      return opened.host.runtime;
    };
    try {
      await hub.serveScope({ scope: 'host', cwd: home, environment, homeDirectory: home, onNotice }, [
        database,
        wake,
        ...(withCalendar ? [calendar] : []),
      ]);
      const hostScope = await hub.sessionParentScope(undefined);
      // This fixture mounts neither Approval nor Feedback, so explicitly attest both empty queues.
      const clear = { read: () => ({ revision: 'fixture', pendingIds: [] }) };
      await hostScope.bind(PO_APPROVAL_WAIT_CONTRACT, clear);
      await hostScope.bind(PO_FEEDBACK_WAIT_CONTRACT, clear);
      await hub.serveScope({ scope: 'workspace', cwd: home, workspaceId, workspaceRoot: home, onNotice });
      catalogReady = true;
      for (const listener of readyListeners) listener();
      readyListeners.clear();
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        token,
        onNotice,
        createGeneralSession: async ({ name, selection, startedBy }) => {
          if (selection?.profile !== profile.name) throw new Error('Fixture profile was not admitted.');
          const id = name === 'Ordinary' ? ordinaryId : sessionId;
          await open(id, false, startedBy);
          return { sessionId: id };
        },
        removeSessionFiles: async (id) => {
          await rm(join(home, 'sessions', 'durable-v1', `${id}.sqlite`));
          if (id === sessionId) dormant = false;
        },
      });
      const api = async (path: string, method = 'GET', body?: unknown) =>
        fetch(`${server.url}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      return {
        hub,
        api,
        open,
        close: async () => {
          try {
            await server.close();
          } finally {
            await hub.close();
          }
        },
      };
    } catch (error) {
      await hub.close();
      throw error;
    }
  }

  async function changeReminder(change: 'expire' | 'remove') {
    const wakePrefix = wakeMigrations[0]!.prefix;
    const persisted = await createTestPoDb(join(home, 'db', 'po.sqlite'));
    try {
      // This minimal host mounts no Intelligence provider. Keep the real evaluator without its optional packet.
      await persisted.database.run(
        `INSERT OR IGNORE INTO ${wakePrefix}_settings (key, value) VALUES ('evaluator', ?)`,
        JSON.stringify({ steeringPacketEnabled: false }),
      );
      expect(
        change === 'remove'
          ? await persisted.database.runCounted(`DELETE FROM ${wakePrefix}_deadlines WHERE session_id = ?`, sessionId)
          : await persisted.database.runCounted(
              `UPDATE ${wakePrefix}_deadlines SET at = ? WHERE session_id = ? AND slot = 'reminder'`,
              Date.now() - 1000,
              sessionId,
            ),
      ).toBe(1);
    } finally {
      await persisted.close();
    }
  }

  let fixture: Awaited<ReturnType<typeof start>> | undefined;
  try {
    fixture = await start();
    const { api: initialApi, hub } = fixture;
    const selection = { profile: profile.name };
    const ordinary = await initialApi('/api/sessions', 'POST', { name: 'Ordinary', selection });
    expect(ordinary.status, `${await ordinary.text()} ${schedulerNotices.join('\n')}`).toBe(201);
    expect(await (await initialApi(`${pathFor(ordinaryId)}/bot`)).json()).toEqual({ revision: 0 });
    const ordinaryRuntime = hub.runtime(ordinaryId)!;
    await (
      await hub.sessionService.prompt!(ordinaryId, 'Plan one fixture routine.')
    ).settled;
    const ordinaryEntries = (await ordinaryRuntime.readEntries()).entries;
    expect(ordinaryEntries).toContainEqual(
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({
          role: 'toolResult',
          isError: true,
          content: [{ type: 'text', text: expect.stringContaining("needs a person's approval") }],
        }),
      }),
    );
    const created = await initialApi('/api/sessions', 'POST', { selection, bot: true });
    expect(created.status, `${await created.text()} ${schedulerNotices.join('\n')}`).toBe(201);
    expect(await (await initialApi(`${sessionPath}/bot`)).json()).toMatchObject({ bot: {} });
    expect(streamSimple).toHaveBeenCalledTimes(2);
    const nudges = async (active: typeof ordinaryRuntime) =>
      (await active.readEntries()).entries.filter(
        (entry) =>
          entry.type === 'message' && entry.message.role === 'custom' && entry.message.customType === 'wake-nudge',
      );
    expect(await nudges(ordinaryRuntime)).toHaveLength(0);

    // Creation arms a reminder instead of starting a turn immediately.
    await fixture.close();
    fixture = undefined;
    await changeReminder('remove');
    fixture = await start(true, true);
    const { api } = fixture;
    const range = `from=${Date.now() - 60_000}&to=${Date.now() + 86_400_000}`;
    const readEvents = async (request: typeof api, status = 'open') => {
      const response = await request(`${eventsPath}?${range}&status=${status}`);
      const body = (await response.json()) as { events: CalendarEvent[] };
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body.events;
    };
    let event: CalendarEvent | undefined;
    await vi.waitFor(async () => {
      event = (await readEvents(api)).find((row) => row.title === 'Fixture routine');
      expect(event, JSON.stringify(schedulerNotices)).toMatchObject({
        schedule,
        target,
        prompt,
        owner: { level: 'session', sessionId, workspaceId },
      });
    });
    const id = event!.id;
    expect(await readEvents(api)).toHaveLength(1);
    const readHistory = async (request: typeof api) => {
      const response = await request(`${eventsPath}/${id}/history`);
      const body = (await response.json()) as { occurrences: CalendarOccurrence[] };
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body.occurrences;
    };
    await vi.waitFor(
      async () => {
        const occurrences = await readHistory(api);
        expect(occurrences, JSON.stringify(occurrences)).toMatchObject([{ state: 'succeeded', sessionId }]);
      },
      {
        timeout: 5000,
      },
    );
    const history = await readHistory(api);
    const [first] = history;
    expect(first?.nominalAt).toBeTypeOf('number');
    expect(first!.dueAt - first!.nominalAt!).toBeGreaterThanOrEqual(0);
    expect(first!.dueAt - first!.nominalAt!).toBeLessThanOrEqual(schedule.randomDelaySeconds * 1000);
    expect(first!.createdAt).toBeGreaterThanOrEqual(first!.dueAt);
    const standing = (await readEvents(api)).find((row) => row.id === id)!;
    expect(standing.nominalDueAt).toBe(first!.nominalAt! + schedule.seconds * 1000);

    await fixture.close();
    fixture = await start();
    const reopened = await fixture.open(sessionId, true);
    expect(await (await fixture.api(`${sessionPath}/bot`)).json()).toMatchObject({ bot: {} });
    const restored = await readEvents(fixture.api);
    expect(restored.find((row) => row.id === id)).toEqual(standing);
    expect(await nudges(reopened)).toMatchObject([
      {
        message: {
          content: expect.stringContaining('Check the fixture routine.'),
          details: {
            initiative: {
              kind: 'wake',
              slot: 'reminder',
              thought: 'Checking the scheduled fixture routine.',
            },
          },
        },
      },
    ]);
    expect(await readHistory(fixture.api)).toEqual(history);

    // Stop the host, make one periodic check overdue, then restart with Wake but not Calendar or Task.
    await fixture.close();
    fixture = undefined;
    await changeReminder('expire');
    fixture = await start(false, true);
    await vi.waitFor(() => expect(mainTurns, schedulerNotices.join('\n')).toBe(6), {
      timeout: 5000,
    });
    expect(evaluatorTurns).toBe(2);
    await fixture.close();
    fixture = await start();
    expect(await nudges(await fixture.open(sessionId, true))).toHaveLength(2);

    // Stop the host, make one more periodic check overdue, and verify shouldAct: false stays silent.
    await fixture.close();
    fixture = undefined;
    await changeReminder('expire');
    fixture = await start(false, true);
    await vi.waitFor(() => expect(evaluatorTurns, schedulerNotices.join('\n')).toBe(3), {
      timeout: 5000,
    });
    await fixture.close();
    fixture = await start();
    const afterSilent = await fixture.open(sessionId, true);
    expect(await nudges(afterSilent)).toHaveLength(2);
    expect(await afterSilent.customSnapshot?.('po.wake-outcome')).toMatchObject({
      available: true,
      entry: {
        data: {
          kind: 'reminder',
          status: 'no-op',
        },
      },
    });
    expect(mainTurns).toBe(6);
    const deleted = await fixture.api(sessionPath, 'DELETE');
    expect(deleted.status, `${await deleted.text()} ${schedulerNotices.join('\n')}`).toBe(200);
    expect((await fixture.api(`${sessionPath}/bot`)).status).toBe(404);
    const deletedApi = fixture.api;
    await vi.waitFor(async () => {
      expect(await readEvents(deletedApi, 'cancelled')).toContainEqual(
        expect.objectContaining({ id, status: 'cancelled' }),
      );
    });
    expect((await deletedApi(`${eventsPath}/${id}/run-now`, 'POST')).status).toBeGreaterThanOrEqual(400);
    expect(await readHistory(deletedApi)).toEqual(history);
    expect(mainTurns).toBe(6);
    expect(evaluatorTurns).toBe(3);
    expect(streamSimple).toHaveBeenCalledTimes(9);
  } finally {
    try {
      await fixture?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}, 20_000);
