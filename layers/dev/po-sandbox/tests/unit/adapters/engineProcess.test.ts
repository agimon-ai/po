import type { PoExtendedProcessSpawner, PoProcessSignal } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { SpawnEngineProcessRunner } from '../../../src/services/engineProcess';

const platform = createNodePlatform();
const runner = new SpawnEngineProcessRunner({
  spawnExtendedProcess: platform.spawnExtendedProcess,
  onSignal: platform.hostProcess.onSignal!,
  env: process.env,
});
const node = process.execPath;
const MISSING_BINARY = 'po-sandbox-missing-binary';

describe('SpawnEngineProcessRunner', () => {
  it('runs a command and reports its exit code', async () => {
    await expect(runner.run(node, ['-e', 'process.exit(3)'])).resolves.toBe(3);
  });

  it('pipes provided input to stdin instead of the terminal', async () => {
    const script = 'let d="";process.stdin.on("data",(c)=>{d+=c}).on("end",()=>process.exit(d==="dockerfile"?0:9))';

    await expect(runner.run(node, ['-e', script], { input: 'dockerfile' })).resolves.toBe(0);
  });

  it('rejects when the command cannot spawn', async () => {
    await expect(runner.run(MISSING_BINARY, [])).rejects.toThrowError();
  });

  it('captures stdout together with the exit code', async () => {
    await expect(runner.capture(node, ['-e', 'process.stdout.write("v1.2")'])).resolves.toEqual({
      exitCode: 0,
      stdout: 'v1.2',
    });
  });

  it('keeps the UTF-8 BOM and replaces invalid or incomplete stdout bytes', async () => {
    const script = 'process.stdout.write(new Uint8Array([239,187,191,195,169,255,226]))';
    await expect(runner.capture(node, ['-e', script])).resolves.toEqual({
      exitCode: 0,
      stdout: '\uFEFFé\uFFFD\uFFFD',
    });
  });

  it('captures a probe failure as its exit code', async () => {
    await expect(runner.capture(node, ['-e', 'process.exit(125)'])).resolves.toEqual({ exitCode: 125, stdout: '' });
  });

  it('answers undefined for an unspawnable probe', async () => {
    await expect(runner.capture(MISSING_BINARY, [])).resolves.toBeUndefined();
  });

  it('forwards termination signals and normalizes null exit codes', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const signalHandlers = new Map<string, () => void>();
    const kill = vi.fn();
    const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];

    const fakeChild = {
      stdin: { end: vi.fn() },
      stdout: { on: vi.fn(), off: vi.fn() },
      kill,
      once: (event: string, listener: (...args: unknown[]) => void) => {
        handlers.set(event, listener);
      },
      off: vi.fn(),
    };
    const fakeRunner = new SpawnEngineProcessRunner({
      spawnExtendedProcess: (() => fakeChild) as unknown as PoExtendedProcessSpawner,
      onSignal: (signal: Exclude<PoProcessSignal, 'SIGKILL'>, listener: () => void) => {
        signalHandlers.set(signal, listener);
        const unsubscribe = vi.fn();
        unsubscribes.push(unsubscribe);
        return unsubscribe;
      },
      env: {},
    });

    const signaled = fakeRunner.run('docker', ['info']);
    signalHandlers.get('SIGTERM')?.();
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    handlers.get('exit')?.(null, 'SIGTERM');
    await expect(signaled).resolves.toBe(1);
    for (const unsub of unsubscribes) expect(unsub).toHaveBeenCalledTimes(1);

    const cleanNull = fakeRunner.run('docker', ['info']);
    handlers.get('exit')?.(null, null);
    await expect(cleanNull).resolves.toBe(0);

    const captured = fakeRunner.capture('docker', ['--version']);
    handlers.get('exit')?.(null);
    await expect(captured).resolves.toEqual({ exitCode: 1, stdout: '' });
  });
});
