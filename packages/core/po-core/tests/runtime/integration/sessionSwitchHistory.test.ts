import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../src/server/directHarnessRuntime';
import { switchModelSettings } from '../../../src/server/sessionModelSwitch';
import { bindSessionSwitch } from '../../../src/systems/main/adapters/headlessSessionSwitch';

const catalog = ['a', 'b', 'c'].map((id): Model<Api> => ({
  id,
  name: id,
  api: 'openai-completions',
  provider: 'fixture',
  baseUrl: 'http://localhost',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: id === 'a' ? 65536 : 2048,
  maxTokens: 256,
}));
const models = {
  getModels: () => catalog,
  getAvailable: async () => catalog,
  getModel: (provider: string, id: string) => catalog.find((m) => m.provider === provider && m.id === id),
  streamSimple: vi.fn(),
  getAuth: vi.fn(),
} as unknown as Models;

it.each([
  { final: 'a', loseAck: false },
  { final: 'c', loseAck: false },
  { final: 'c', loseAck: true },
])(
  'persists only the winning checkpoint across reconnect and restart: a -> b -> $final, lost completion acknowledgement: $loseAck',
  async ({ final, loseAck }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-switch-history-'));
    const platform = createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;
    const open = async (resume = false) => {
      const runtime = await createDirectHarnessRuntime({
        platform,
        cwd: root,
        sessionId: 'switch_history',
        resume,
        models,
        model: catalog[0]!,
        compaction: { enabled: false, keepRecentTokens: 0 },
        beforeCompaction: async () => {
          const summary = ++runs === 1 ? 'obsolete' : 'winner';
          await gate;
          return { compaction: { summary, tokensBefore: 5000, retainedTail: [] } };
        },
      });
      const binding = bindSessionSwitch(
        {
          platform,
          runtime,
          options: { interaction: 'interactive' },
          reportFailure: vi.fn(),
          mcpLifecycle: new AbortController(),
        } as unknown as Parameters<typeof bindSessionSwitch>[0],
        {
          settleHost: async () => {},
          readAppliedContext: () => ({
            session: { revision: 1 },
            selection: { modes: [], domains: [], preset: 'default', profile: null },
          }),
          async *entriesNewestFirst() {
            yield* (await runtime.readEntries()).entries.reverse();
          },
        } as unknown as Parameters<typeof bindSessionSwitch>[1],
      );
      let unbind = binding.bind();
      if (resume) {
        expect(await binding.canAdmitOpening()).toBe(!loseAck);
        await binding.restore();
      }
      return {
        runtime,
        coordinator: runtime.settingsSwitch!,
        reconnect() {
          unbind();
          unbind = binding.bind();
        },
        async close() {
          unbind();
          await binding.close();
          await runtime.dispose();
        },
      };
    };
    let host = await open();
    const setModel = vi.spyOn(host.runtime, 'setModel');
    if (loseAck) {
      const append = host.runtime.appendCustomEntryOnce.bind(host.runtime);
      vi.spyOn(host.runtime, 'appendCustomEntryOnce').mockImplementation(async (...args) => {
        const id = await append(...args);
        const [kind, receipt] = args;
        if (kind === 'po.settings-switch.v1' && (receipt as { phase: string }).phase === 'complete')
          throw new Error('Acknowledgement lost after durable append');
        return id;
      });
    }
    const pick = (id: string) =>
      switchModelSettings(
        host.runtime,
        { model: { provider: 'fixture', id }, ...(id === 'c' ? { thinkingLevel: 'high' as const } : {}) },
        'session.setModelSettings',
        undefined,
        false,
        'pick-' + id,
      );
    const check = async () => {
      const { entries } = await host.runtime.readEntries();
      expect(entries.filter((entry) => entry.type === 'compaction')).toMatchObject(
        final === 'a' ? [] : [{ summary: expect.stringContaining('winner') }],
      );
      expect(await host.runtime.readAgentSelection()).toMatchObject({
        model: { id: final },
        thinkingLevel: final === 'c' ? 'high' : 'off',
      });
      expect(host.coordinator.outcome?.('pick-b')?.status).toBe('superseded');
    };
    try {
      await host.runtime.appendMessage({ role: 'user', content: 'prior context '.repeat(2000), timestamp: 1 });
      await host.runtime.appendMessage({ role: 'user', content: 'current request', timestamp: 2 });
      await pick('b');
      await vi.waitFor(() => expect(runs, JSON.stringify(host.coordinator.current())).toBe(1));
      host.reconnect();
      expect(host.runtime.settingsSwitch?.current()?.phase).toBe('compacting');
      await pick(final);
      release();
      await vi.waitFor(() =>
        expect(host.coordinator.current()).toMatchObject(
          loseAck ? { phase: 'failed', persistenceFailed: true, retryable: false } : { phase: 'complete' },
        ),
      );
      expect(setModel.mock.calls.map(([model]) => model.id)).toEqual(final === 'a' ? [] : ['c']);
      await check();
      await host.close();
      host = await open(true);
      if (loseAck) {
        const status = host.coordinator.current()!;
        expect(status).toMatchObject({ phase: 'failed', held: true, restored: true, retryable: false });
        await expect(host.coordinator.retry(status.id)).rejects.toThrow();
      }
      await check();
      expect(runs).toBe(final === 'a' ? 1 : 2);
    } finally {
      release();
      await host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
