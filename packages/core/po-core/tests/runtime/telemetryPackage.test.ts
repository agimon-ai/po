import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { describe, expect, it, vi } from 'vitest';

const packageRoot = new URL('../../', import.meta.url);
const logsinkRoot = new URL('../../tooling/po-logsink/', packageRoot);
const require = createRequire(import.meta.url);

describe('core telemetry package boundary', () => {
  it('publishes ESM, CJS and type targets with @opentelemetry/api owned by po-logsink', async () => {
    const manifest = JSON.parse(await readFile(new URL('package.json', packageRoot), 'utf8'));
    const logsinkManifest = JSON.parse(await readFile(new URL('package.json', logsinkRoot), 'utf8'));
    expect(manifest.exports['./telemetry']).toEqual({
      types: './dist/telemetry.d.mts',
      import: './dist/telemetry.mjs',
      require: './dist/telemetry.cjs',
    });
    for (const target of Object.values(manifest.exports['./telemetry']) as string[])
      await expect(access(new URL(target, packageRoot))).resolves.toBeUndefined();
    expect(manifest.dependencies['@agimon-ai/po-telemetry']).toBeUndefined();
    expect(manifest.dependencies['@agimon-ai/po-logsink']).toBe('workspace:*');
    expect(manifest.dependencies['@opentelemetry/api']).toBeUndefined();
    expect(logsinkManifest.dependencies['@opentelemetry/api']).toBe('1.9.1');
    expect(logsinkManifest.exports['./telemetry/core']).toEqual({
      import: './dist/telemetry/core.mjs',
      require: './dist/telemetry/core.cjs',
    });
  });

  it.each(['esm', 'cjs'] as const)('shares observers across po-core and po-logsink in %s', async (format) => {
    const suffix = format === 'esm' ? 'mjs' : 'cjs';
    const telemetryPath = new URL(`dist/telemetry.${suffix}`, packageRoot);
    const serverPath = new URL(`dist/serverTelemetry.${suffix}`, packageRoot);
    const logsinkCorePath = new URL(`dist/telemetry/core.${suffix}`, logsinkRoot);
    const telemetry: typeof import('../../src/exports/telemetry') =
      format === 'esm' ? await import(telemetryPath.href) : require(telemetryPath.pathname);
    const server: typeof import('../../src/services/serverTelemetry') =
      format === 'esm' ? await import(serverPath.href) : require(serverPath.pathname);
    const logsinkCore: typeof import('@agimon-ai/po-logsink/telemetry/core') =
      format === 'esm' ? await import(logsinkCorePath.href) : require(logsinkCorePath.pathname);
    const observer = vi.fn();
    const logsinkObserver = vi.fn();
    const unsubscribe = telemetry.subscribeTelemetryRecords(observer);
    const unsubscribeLogsink = logsinkCore.subscribeTelemetryRecords(logsinkObserver);
    const producer = server.createServerTelemetry({ env: { AGENT_TELEMETRY_DISABLED: '1' } });
    try {
      await producer.recordEvent('po_core.shared_observer');
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ event: 'po_core.shared_observer' }));
      expect(logsinkObserver).toHaveBeenCalledWith(expect.objectContaining({ event: 'po_core.shared_observer' }));
    } finally {
      unsubscribe();
      unsubscribeLogsink();
      await producer.shutdown();
    }
  });

  it('shares observer state across ESM and CJS instances', async () => {
    const esmCore: typeof import('@agimon-ai/po-logsink/telemetry/core') = await import(
      new URL('dist/telemetry/core.mjs', logsinkRoot).href
    );
    const cjsServer: typeof import('../../src/services/serverTelemetry') = require(
      new URL('dist/serverTelemetry.cjs', packageRoot).pathname,
    );
    const observer = vi.fn();
    const unsubscribe = esmCore.subscribeTelemetryRecords(observer);
    const producer = cjsServer.createServerTelemetry({ env: { AGENT_TELEMETRY_DISABLED: '1' } });
    try {
      await producer.recordEvent('po_core.cross_format_observer');
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ event: 'po_core.cross_format_observer' }));
    } finally {
      unsubscribe();
      await producer.shutdown();
    }
  });

  it('keeps the Node adapter dynamic and absent from the portable telemetry core', async () => {
    const entry = await readFile(new URL('dist/telemetry.mjs', packageRoot), 'utf8');
    const files = [...entry.matchAll(/from ["'](\.\/[^"']+)["']/gu)].map((match) => match[1]);
    const sources = await Promise.all(files.map((file) => readFile(new URL(`dist/${file}`, packageRoot), 'utf8')));
    expect([entry, ...sources].join('\n')).toContain('@agimon-ai/po-logsink/telemetry/node');

    const portableCore = await readFile(new URL('dist/telemetry/core.mjs', logsinkRoot), 'utf8');
    expect(portableCore).not.toMatch(/@opentelemetry\/(?:sdk-|exporter-|resources|otlp-)|telemetry\/node/u);
  });
});
