// Real workerd smoke test for isolated MemoryStorage ephemeral forks running beside a
// Durable Object-backed parent DirectHarnessRuntime. Verifies snapshot fidelity,
// pre-disposal followUp continuation, discard handling, auxiliary usage accounting,
// and complete parent isolation (messages and Durable Object SQLite tables).
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type Models,
  type Usage,
} from '@earendil-works/pi-ai';

import { createHeadlessEphemeralForkService } from '../../../../../core/po-core/src/systems/child/adapters/headlessEphemeralFork';
import { createDurableObjectPlatform } from '../../../src/composition/platform';

const FORK_USAGE: Usage = {
  input: 55,
  output: 21,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 76,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

const model: Model<Api> = {
  id: 'ephemeral-fork-smoke',
  name: 'Ephemeral Fork Smoke',
  api: 'openai-completions',
  provider: 'smoke',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000,
  maxTokens: 1_000,
};

function makeAssistantMessage(text: string, usage: Usage = FORK_USAGE): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function createScriptedModels(options: {
  responses: readonly string[];
  seenMessages?: Array<readonly Message[]>;
  usage?: Usage;
}): Models {
  let index = 0;
  return {
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getAvailable: async () => [model],
    getAuth: async () => undefined,
    streamSimple: (_activeModel: Model<Api>, context: { messages: readonly Message[] }) => {
      options.seenMessages?.push(structuredClone(context.messages));
      const text = options.responses[index++] ?? '{"shouldAct":false,"action":null}';
      const message = makeAssistantMessage(text, options.usage);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
      });
      return stream;
    },
  } as unknown as Models;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } => {
      return typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text';
    })
    .map((part) => part.text)
    .join('');
}

function show(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function check(pass: boolean, message: string): void {
  if (!pass) throw new Error(message);
}

function snapshotSqliteRowCounts(state: DurableObjectState): Record<string, number> {
  const tables = state.storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray();
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""');
    const row = state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM "${escaped}"`).one();
    counts[name] = row.count;
  }
  return counts;
}

function snapshotEntries(state: DurableObjectState): Array<{ id: number; record: string }> {
  return state.storage.sql.exec<{ id: number; record: string }>('SELECT id, record FROM entries ORDER BY id').toArray();
}

function serializeMessages(messages: readonly Message[]): string {
  return JSON.stringify(messages);
}

async function waitForIdle(wait: () => Promise<void>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await Promise.race([
    wait(),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for idle (deadline ${deadline})`)),
        timeoutMs,
      ),
    ),
  ]);
}

export class EphemeralForkProbe {
  readonly #state: DurableObjectState;
  readonly #platform;
  readonly #scenarios = new Map<string, () => Promise<void>>();

  constructor(state: DurableObjectState) {
    this.#state = state;
    this.#platform = createDurableObjectPlatform({ storage: state.storage, objectId: state.id.toString() });

    this.#scenarios.set('isolated memory fork preserves parent state', async () => {
      const parentModels = createScriptedModels({ responses: ['parent-ack-1'] });
      const parent = await createDirectHarnessRuntime({
        cwd: '/workspace',
        platform: this.#platform,
        sessionId: 'parent-fork-isolation',
        model,
        models: parentModels,
      });

      const parentPrompt = 'Parent marker: remember alpha-42';
      const forkPrompt = 'Fork-only prompt: evaluate wake alpha-42';
      const forkReply = '{"shouldAct":true,"action":"Check alpha-42 status"}';

      await parent.prompt(parentPrompt);
      await waitForIdle(() => parent.lane.waitForIdle(BACKGROUND_CONTEXT));

      const parentViewBefore = await parent.lane.context(BACKGROUND_CONTEXT);
      const serializedBefore = serializeMessages(parentViewBefore.messages);
      const sqlCountsBefore = snapshotSqliteRowCounts(this.#state);
      const entriesBefore = snapshotEntries(this.#state);

      check(serializedBefore.includes(parentPrompt), 'Expected parent prompt in committed parent context');
      check(serializedBefore.includes('parent-ack-1'), 'Expected parent reply in committed parent context');

      const seenForkMessages: Array<readonly Message[]> = [];
      const forkModels = createScriptedModels({
        responses: [forkReply],
        seenMessages: seenForkMessages,
        usage: FORK_USAGE,
      });

      const forkService = createHeadlessEphemeralForkService({
        runtime: parent,
        models: () => forkModels,
      });

      try {
        const fork = await forkService.open({ metadata: { probe: 'workerd-smoke' } });
        try {
          check(
            typeof fork.forkAt === 'number' && fork.forkAt > 0,
            `Expected positive forkAt cursor, got ${show(fork.forkAt)}`,
          );

          const result = await fork.run(forkPrompt, async (idle) => {
            check(idle.assistantText === forkReply, `Unexpected fork assistantText: ${show(idle.assistantText)}`);
            check(idle.turnCount >= 1, `Expected turnCount >= 1, got ${idle.turnCount}`);
            return {
              kind: 'complete',
              value: JSON.parse(idle.assistantText!) as { shouldAct: boolean; action: string },
            };
          });

          check(result.status === 'completed', `Expected completed fork result, got ${show(result)}`);
          if (result.status === 'completed') {
            check(result.value.shouldAct === true, `Expected shouldAct true, got ${show(result.value)}`);
            check(result.value.action === 'Check alpha-42 status', `Unexpected action: ${show(result.value.action)}`);
          }
        } finally {
          await fork.dispose();
        }
      } finally {
        await forkService.close();
      }

      // Snapshot fidelity: fork model observed the parent's committed prompt and reply.
      const flattenedSeen = seenForkMessages
        .flat()
        .map((m) => extractText(m.content))
        .join('\n');
      check(flattenedSeen.includes(parentPrompt), 'Expected fork model context to include parent prompt');
      check(flattenedSeen.includes('parent-ack-1'), 'Expected fork model context to include parent reply');
      check(flattenedSeen.includes(forkPrompt), 'Expected fork model context to include fork prompt');

      // Parent isolation: parent context messages are byte-for-byte unchanged and contain zero fork text.
      const parentViewAfter = await parent.lane.context(BACKGROUND_CONTEXT);
      const serializedAfter = serializeMessages(parentViewAfter.messages);
      check(
        serializedAfter === serializedBefore,
        `Parent context mutated after ephemeral fork.\nBefore: ${serializedBefore}\nAfter: ${serializedAfter}`,
      );
      check(!serializedAfter.includes(forkPrompt), 'Fork prompt leaked into parent context');
      check(!serializedAfter.includes(forkReply), 'Fork reply leaked into parent context');

      // Storage isolation: only a single po.usage auxiliary record is appended; no child rows or fork messages exist.
      const entriesAfter = snapshotEntries(this.#state);
      const beforeIds = new Set(entriesBefore.map((entry) => entry.id));
      const addedEntries = entriesAfter.filter((entry) => !beforeIds.has(entry.id));
      check(
        addedEntries.length === 1,
        `Expected exactly 1 auxiliary po.usage entry appended, got ${addedEntries.length}: ${show(addedEntries)}`,
      );
      const parsedAdded = JSON.parse(addedEntries[0].record) as {
        kind?: string;
        data?: { details?: { source?: string; probe?: string }; usage?: { totalTokens?: number } };
      };
      check(parsedAdded.kind === 'po.usage', `Expected added entry kind po.usage, got ${show(parsedAdded)}`);
      check(
        parsedAdded.data?.details?.source === 'ephemeral-fork',
        `Expected usage details.source ephemeral-fork, got ${show(parsedAdded)}`,
      );
      check(
        parsedAdded.data?.usage?.totalTokens === FORK_USAGE.totalTokens,
        `Expected usage totalTokens ${FORK_USAGE.totalTokens}, got ${show(parsedAdded)}`,
      );
      check(!addedEntries[0].record.includes(forkPrompt), 'Fork prompt leaked into usage entry');
      check(!addedEntries[0].record.includes(forkReply), 'Fork reply leaked into usage entry');

      const sqlCountsAfter = snapshotSqliteRowCounts(this.#state);
      for (const [table, beforeCount] of Object.entries(sqlCountsBefore)) {
        if (table === 'entries' || table === 'record_ids' || table.toLowerCase().includes('doc')) {
          continue;
        }
        const afterCount = sqlCountsAfter[table];
        check(
          afterCount === beforeCount,
          `Expected DO SQLite table ${table} row count to stay ${beforeCount}, got ${afterCount}`,
        );
      }

      await parent.dispose();
    });

    this.#scenarios.set('followUp continuation stays isolated from parent', async () => {
      const parentModels = createScriptedModels({ responses: ['parent-ack-2'] });
      const parent = await createDirectHarnessRuntime({
        cwd: '/workspace',
        platform: this.#platform,
        sessionId: 'parent-fork-followup',
        model,
        models: parentModels,
      });

      await parent.prompt('Parent seed for followUp test');
      await waitForIdle(() => parent.lane.waitForIdle(BACKGROUND_CONTEXT));

      const beforeMessages = serializeMessages((await parent.lane.context(BACKGROUND_CONTEXT)).messages);
      const forkModels = createScriptedModels({
        responses: ['not json yet', '{"shouldAct":false,"action":null}'],
      });
      const forkService = createHeadlessEphemeralForkService({
        runtime: parent,
        models: () => forkModels,
      });

      try {
        const fork = await forkService.open();
        try {
          const result = await fork.run('initial-fork-prompt', async (idle) => {
            if (idle.idleCount === 1) {
              check(idle.assistantText === 'not json yet', `Unexpected first fork reply: ${show(idle.assistantText)}`);
              return { kind: 'followUp', text: 'reply with strict json', requestId: 'followup-req-1' };
            }
            check(
              idle.assistantText === '{"shouldAct":false,"action":null}',
              `Unexpected second fork reply: ${show(idle.assistantText)}`,
            );
            return { kind: 'complete', value: { turns: idle.turnCount, decision: JSON.parse(idle.assistantText!) } };
          });

          check(result.status === 'completed', `Expected completed followUp fork, got ${show(result)}`);
          if (result.status === 'completed') {
            check(result.value.turns >= 2, `Expected >= 2 turns after followUp, got ${result.value.turns}`);
          }
        } finally {
          await fork.dispose();
        }
      } finally {
        await forkService.close();
      }

      const afterMessages = serializeMessages((await parent.lane.context(BACKGROUND_CONTEXT)).messages);
      check(afterMessages === beforeMessages, 'Parent context changed after followUp ephemeral fork');
      check(!afterMessages.includes('initial-fork-prompt'), 'Initial fork prompt leaked into parent');
      check(!afterMessages.includes('reply with strict json'), 'Follow-up prompt leaked into parent');
      check(!afterMessages.includes('not json yet'), 'Intermediate fork reply leaked into parent');

      await parent.dispose();
    });

    this.#scenarios.set('discarded fork leaves zero parent side effects', async () => {
      const parentModels = createScriptedModels({ responses: ['parent-ack-3'] });
      const parent = await createDirectHarnessRuntime({
        cwd: '/workspace',
        platform: this.#platform,
        sessionId: 'parent-fork-discard',
        model,
        models: parentModels,
      });

      await parent.prompt('Parent seed for discard test');
      await waitForIdle(() => parent.lane.waitForIdle(BACKGROUND_CONTEXT));

      const beforeMessages = serializeMessages((await parent.lane.context(BACKGROUND_CONTEXT)).messages);
      const sqlCountsBefore = snapshotSqliteRowCounts(this.#state);

      const forkModels = createScriptedModels({
        responses: ['discard-me-reply'],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      const forkService = createHeadlessEphemeralForkService({
        runtime: parent,
        models: () => forkModels,
      });

      try {
        const fork = await forkService.open();
        try {
          const result = await fork.run('discard-me-prompt', async () => ({
            kind: 'discard',
            reason: 'stale-in-workerd',
          }));
          check(result.status === 'discarded', `Expected discarded result, got ${show(result)}`);
          if (result.status === 'discarded') {
            check(result.reason === 'stale-in-workerd', `Unexpected discard reason: ${show(result.reason)}`);
          }
        } finally {
          await fork.dispose();
        }
      } finally {
        await forkService.close();
      }

      const afterMessages = serializeMessages((await parent.lane.context(BACKGROUND_CONTEXT)).messages);
      const sqlCountsAfter = snapshotSqliteRowCounts(this.#state);
      check(afterMessages === beforeMessages, 'Parent context changed after discarded fork');
      check(
        JSON.stringify(sqlCountsAfter) === JSON.stringify(sqlCountsBefore),
        `Expected zero DO SQLite changes on discarded zero-usage fork. Before: ${show(sqlCountsBefore)}, After: ${show(sqlCountsAfter)}`,
      );

      await parent.dispose();
    });
  }

  async fetch(request: Request): Promise<Response> {
    const name = new URL(request.url).searchParams.get('scenario') ?? '';
    const run = this.#scenarios.get(name);
    if (!run) return Response.json({ ok: false, error: `Unknown scenario: ${name}` }, { status: 404 });
    try {
      await run();
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? (error.stack ?? error.message) : show(error) });
    }
  }
}

interface Env {
  PROBE: DurableObjectNamespace;
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const object = new URL(request.url).searchParams.get('object') ?? 'ephemeral-fork';
    const response = await env.PROBE.get(env.PROBE.idFromName(object)).fetch(request.url);
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  },
};

export default worker;
