import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, describe, expect, it } from 'vitest';

import { edgeInputOptions } from '../edgeBuild';

async function edgeBuild(entry: string, outDir: string): Promise<void> {
  const options = edgeInputOptions([]);
  await build({
    entry: { entry },
    outDir,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...options,
  });
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-intel-workerd-'));
afterAll(() => {
  fs.rmSync(out, { recursive: true, force: true });
});

describe('intelligence runtime parity in workerd', () => {
  it('verifies registration, collection, cancellation, authority denial, and teardown on edge', async () => {
    const { createTestHarness } = await import('wrangler');
    const entry = path.join(out, 'intelligence-entry.ts');
    const root = path.join(out, 'intelligence-worker');
    const intelligenceAuthorityPath = path
      .resolve(import.meta.dirname, '../src/composition/intelligenceAuthority.ts')
      .replace(/\\/g, '/');

    fs.writeFileSync(
      entry,
      `
import { defineIntelligenceContributor, PO_INTELLIGENCE_SCHEMA_VERSION } from '@agimon-ai/po-core/intelligence';
import { createContributorRegistry, createIntelligenceEngine } from '@agimon-ai/po-intelligence';
import { createCloudIntelligenceAuthorityService } from '${intelligenceAuthorityPath}';

export const intelligenceWorker = {
  async fetch() {
    const results: Record<string, unknown> = {};

    // 1. Authority denial: hosted mode without verified principal fails closed
    const missingAuth = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-workerd',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => undefined,
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      trustedAssistant: () => true,
    });
    let missingCode = 'none';
    try {
      missingAuth.resolve();
    } catch (error) {
      missingCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    }
    results.missingHostedAuthCode = missingCode;

    // 2. Valid hosted authority context
    let current = true;
    const authorityService = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-workerd',
      sessionGeneration: 'gen-1',
      isCurrent: () => current,
      environmentKind: () => 'hosted',
      principal: () => ({
        issuer: 'https://issuer.example',
        subject: 'user-edge',
        identityKind: 'hosted',
        org: 'org-edge',
      }),
      workspaceId: () => 'ws-edge',
      allowsWorkspace: () => true,
      trustedAssistant: () => true,
      selfWakeAuthorized: () => true,
      sessionAudience: () => 'private',
    });

    const authority = authorityService.resolve();
    results.hasFingerprint = typeof authority.authorityFingerprint === 'string' && authority.authorityFingerprint.length > 0;
    results.selfDestinationAllowed = authority.permittedDestinations.includes('private:' + authority.partitionKey);

    // 3. Registration & collection
    const registry = createContributorRegistry();
    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => (current ? authorityService.resolve() : undefined),
    });

    const registration = registry.register(
      defineIntelligenceContributor({
        id: 'edge-parity-test',
        label: 'Edge Parity Test',
        version: '1.0.0',
        description: 'Verifies genuine workerd registration and collection.',
        families: ['signal', 'opportunity'],
        async collect(ctx) {
          if (ctx.signal.aborted) {
            return { items: [], removedIds: [] };
          }
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 10);
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            }, { once: true });
          });
          const now = Date.now();
          return {
            items: [
              {
                version: PO_INTELLIGENCE_SCHEMA_VERSION,
                id: 'sig-edge-1',
                kind: 'signal',
                revision: 'rev-1',
                observedAt: new Date(now).toISOString(),
                expiresAt: new Date(now + 60_000).toISOString(),
                audience: { scope: 'personal', partitionKey: ctx.authority.partitionKey },
                references: [],
                signalType: 'edge-check',
                state: 'ready',
                summary: 'Workerd parity signal collected.',
              },
            ],
            removedIds: [],
          };
        },
      }),
    );

    results.registeredCount = registry.entries().length;
    const packet = await engine.collectPacket({ reason: 'manual', triggerId: 'workerd-1' });
    results.collectedSignalIds = packet.signals.map((item) => item.id);

    // 4. Cancellation (pre-aborted signal must not publish late items)
    const abortController = new AbortController();
    abortController.abort();
    const cancelledPacket = await engine.collectPacket({
      reason: 'manual',
      triggerId: 'workerd-cancel',
      signal: abortController.signal,
    });
    results.cancelledSignalCount = cancelledPacket.signals.length;

    // 5. Revoked authority fails closed
    current = false;
    let revokedCode = 'none';
    try {
      authorityService.resolve();
    } catch (error) {
      revokedCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    }
    results.revokedAuthCode = revokedCode;
    let revokedCollectCode = 'none';
    try {
      await engine.collectPacket({ reason: 'manual', triggerId: 'workerd-revoked' });
    } catch (error) {
      revokedCollectCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    }
    results.revokedCollectCode = revokedCollectCode;

    // 6. Teardown
    registration.dispose();
    results.afterDisposeCount = registry.entries().length;
    engine.dispose();
    registry.dispose();
    results.engineDisposed = engine.disposed;
    results.registryDisposed = registry.disposed;

    return Response.json(results);
  },
};
export { intelligenceWorker as default };
`,
    );

    await edgeBuild(entry, root);
    fs.writeFileSync(
      path.join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'intelligence-edge-test',
        main: 'entry.js',
        compatibility_date: '2026-10-01',
        compatibility_flags: ['nodejs_compat'],
      }),
    );

    const server = createTestHarness({ root, workers: [{ configPath: 'wrangler.json' }] });
    try {
      await server.listen();
      const response = await server.fetch('/');
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toEqual({
        missingHostedAuthCode: 'missing-hosted-credentials',
        hasFingerprint: true,
        selfDestinationAllowed: true,
        registeredCount: 1,
        collectedSignalIds: ['sig-edge-1'],
        cancelledSignalCount: 0,
        revokedAuthCode: 'revoked-authority',
        revokedCollectCode: 'revoked-authority',
        afterDisposeCount: 0,
        engineDisposed: true,
        registryDisposed: true,
      });
    } finally {
      await server.close();
    }
  }, 60000);
});
