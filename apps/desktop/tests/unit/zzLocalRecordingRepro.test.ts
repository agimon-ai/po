// TEMPORARY local reproduction harness. Delete after diagnosis. Runs only with PO_LOCAL_RECORDING_REPRO=1.
import type { ChildProcess } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const children: { args: unknown; child: ChildProcess; stderr: string; exit?: unknown }[] = [];
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      const entry = { args: [args[0], args[1]], child, stderr: '' as string, exit: undefined as unknown };
      child.stderr?.on('data', (c: Buffer | string) => (entry.stderr += String(c)));
      child.once('exit', (code, signal) => (entry.exit = { code, signal, at: new Date().toISOString() }));
      children.push(entry);
      return child;
    },
  };
});
vi.mock('electron', () => ({
  systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => 'granted' },
}));

import { createMacOsComputerUseBackend } from '../../src/adapters/macos/computerUseBackend';

const native = '/Applications/Po.app/Contents/Resources/native';

describe.runIf(process.env.PO_LOCAL_RECORDING_REPRO === '1')('local recording repro', () => {
  it('records the ChatGPT window with one observation', async () => {
    const backend = createMacOsComputerUseBackend({
      helperPath: path.join(native, 'po-computer-use-helper'),
      agentDesktopPath: path.join(native, 'agent-desktop'),
    });
    const targets = (await backend.targets()) as { targets?: Record<string, unknown>[] } | Record<string, unknown>[];
    const list = Array.isArray(targets) ? targets : (targets.targets ?? []);
    const target = list.find((t) => t.windowTitle === 'ChatGPT' && t.bundleId === 'com.google.chrome.for.testing');
    expect(target).toBeDefined();
    const grantId = `repro-${Date.now()}`;
    const staging = path.join(os.tmpdir(), 'po-computer-use', grantId, 'recording.mp4');
    const size = async () => (await stat(staging).catch(() => undefined))?.size;
    const log: unknown[] = [];
    try {
      await backend.activate({
        sessionId: 's',
        grantId,
        runId: 'r',
        expiresAt: Date.now() + 120_000,
        payload: { target, traceConsent: true },
      });
      await new Promise((r) => setTimeout(r, 3000));
      log.push({ beforeObserve: await size(), recorder: children[0]?.exit ?? 'running' });
      const observed = (await backend.observe({
        sessionId: 's',
        grantId,
        payload: { grantId, includeScreenshot: false, limit: 3 },
      })) as { snapshotId?: string };
      log.push({ observed: observed.snapshotId, at: new Date().toISOString() });
      for (const delay of [1000, 2000, 3000]) {
        await new Promise((r) => setTimeout(r, delay));
        log.push({
          afterObserveMs: delay,
          size: await size(),
          recorder: children.find((c) => String(c.args).includes('record'))?.exit ?? 'running',
        });
      }
      log.push({ stopped: await backend.stop({ sessionId: 's', grantId, reason: 'requested' }) });
    } catch (error) {
      log.push({ error: String(error) });
    }
    log.push({ staging: await readdir(path.dirname(staging)).catch(String) });
    log.push({ children: children.map(({ args, stderr, exit }) => ({ args, exit, stderr: stderr.slice(-1500) })) });
    console.log(JSON.stringify(log, null, 2));
  }, 90_000);
});
