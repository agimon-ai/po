import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createNetworkNamespace,
  createSessionsNamespace,
  PO_SESSION_OPERATIONS_SERVICE,
  type SessionOperations,
} from '@agimon-ai/po-network';
import { describe, expect, it, vi } from 'vitest';

import { cloudSessionPlugin } from '../src/composition/cloudTeam';

describe('cloudSessionPlugin AX parity (TP3/TP7)', () => {
  async function mountCloudOperations() {
    const send = vi.fn(async () => undefined);
    const list = vi.fn(async () => [{ sessionId: 's-2', name: 'Peer', workspaceId: 'ws-1' }]);
    const read = vi.fn(async () => ({ live: true, state: { isIdle: true, hasPendingMessages: false } }));
    const base = defineEffectServerPlugin({
      name: '@agimon-ai/po-network',
      session: { roots: [], contributions: {} },
    });
    const wrapped = cloudSessionPlugin(base, { list, read, send });
    const scope = await PoServerScope.open('session');
    const server = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', sessionId: 's-1', onNotice: () => undefined },
    });
    await scope.serve({ host: server, platform: createNodePlatform() });
    await scope.install([wrapped]);
    const provided = scope.lookup(PO_SESSION_OPERATIONS_SERVICE) as SessionOperations | undefined;
    return {
      operations: provided!,
      send,
      list,
      read,
      release: async () => {
        await scope.dispose();
        server.dispose();
      },
    };
  }

  it('exposes typed discover() declarations with zero Promise<unknown>, omits pending/purpose, and enforces 1-8000 char send limit', async () => {
    const { operations, send, release } = await mountCloudOperations();
    try {
      expect(operations).toBeDefined();
      const net = createNetworkNamespace({
        sessionId: 's-1',
        operations,
        assertAvailable: () => undefined,
      });
      const sess = createSessionsNamespace({
        sessionId: 's-1',
        operations,
        assertAvailable: () => undefined,
        createSession: async () => ({ sessionId: 's-3' }),
        sessionWorkspaceId: 'ws-1',
        isCoordinator: () => true,
      } as never);

      const run = { sessionId: 's-1', signal: new AbortController().signal, onDispose: () => undefined };
      assertCodemodeContract({ namespace: sess, run });
      assertCodemodeContract({
        namespace: net,
        run,
        examples: `(await network.send({to:'peer',text:'hi'})).delivered;
// @ts-expect-error Cloud has no ask ledger
network.pending();`,
      });
      expect(net.declarations).not.toContain('Promise<unknown>');
      expect(sess.declarations).not.toContain('Promise<unknown>');
      expect(net.declarations).not.toContain('purpose?:');
      expect(net.declarations).not.toContain('pending(');
      expect(net.declarations).toContain('Queued follow-up');
      expect(net.declarations).not.toContain('Immediate steer');
      expect(net.declarations).toContain('1 to 8,000 characters');

      const bound = net.bind({
        sessionId: 's-1',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never) as { send(raw: unknown): Promise<unknown>; pending?: unknown };

      expect(bound.pending).toBeUndefined();
      // Rejects purpose on Cloud (no approval gate).
      await expect(bound.send({ to: 's-2', text: 'hello', purpose: 'reason' })).rejects.toThrow(
        'Unknown operation field.',
      );
      // Enforces 1-8000 char limit at the namespace send boundary.
      await expect(bound.send({ to: 's-2', text: 'a'.repeat(8001) })).rejects.toThrow(
        'Expected a message of 1 to 8000 characters.',
      );
      const ok = await bound.send({ to: 's-2', text: 'a'.repeat(8000) });
      expect(ok).toEqual({ to: 's-2', delivered: true, sender: 's-1' });
      expect(send).toHaveBeenCalledWith('s-2', 'a'.repeat(8000));
    } finally {
      await release?.();
    }
  });
});
