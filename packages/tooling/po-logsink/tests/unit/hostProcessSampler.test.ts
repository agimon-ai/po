/**
 * The sampler exists to answer "which process is eating the core", so what
 * matters is that a CPU-time delta becomes a correct percentage and that the
 * cases which would silently corrupt that (a first tick with no baseline, a
 * recycled pid) are dropped rather than reported as a spike.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  type HostProcessSample,
  HostProcessSamplerService,
  isTrackedProcessCommand,
  METRIC_CPU_PERCENT,
  METRIC_RSS_BYTES,
  parseCpuSeconds,
  parsePsOutput,
  redactProcessCommand,
} from '../../src/services/HostProcessSamplerService';
import type { MetricPointInput, MetricPointService } from '../../src/services/MetricPointService';

const TICK_MS = 10_000;

function createMetricsStub() {
  const recorded: MetricPointInput[][] = [];
  const service = {
    record: vi.fn(async (points: MetricPointInput[]) => {
      recorded.push(points);
      return points.length;
    }),
  } as unknown as MetricPointService;
  return { service, recorded };
}

function sample(overrides: Partial<HostProcessSample> = {}): HostProcessSample {
  return {
    pid: 100,
    ppid: 1,
    pgid: 100,
    startedAt: 'Fri Aug 7 20:50:20 2026',
    cpuSeconds: 0,
    rssBytes: 1024,
    command: 'node',
    ...overrides,
  };
}

function pointFor(points: MetricPointInput[], metric: string): MetricPointInput | undefined {
  return points.find((point) => point.metric === metric);
}

describe('parseCpuSeconds', () => {
  it('reads every shape ps emits', () => {
    expect(parseCpuSeconds('0:01.50')).toBeCloseTo(1.5);
    expect(parseCpuSeconds('1:30.00')).toBeCloseTo(90);
    expect(parseCpuSeconds('2:00:00.00')).toBeCloseTo(7200);
    expect(parseCpuSeconds('1-00:00:00.00')).toBeCloseTo(86_400);
  });

  it('reports unparseable input rather than guessing zero', () => {
    expect(Number.isNaN(parseCpuSeconds('not-a-time'))).toBe(true);
  });
});

describe('parsePsOutput', () => {
  it('keeps the command and parses both lstart field orders', () => {
    const rows = parsePsOutput(
      [
        '  501     1   501   1:00.00  20480 Fri Aug  7 20:50:20 2026 node',
        'garbage line',
        '  502   501   501   0:30.00  1024 Wed 12 Aug 20:51:20 2026 workerd',
        '',
      ].join('\n'),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      pid: 501,
      ppid: 1,
      pgid: 501,
      startedAt: 'Fri Aug 7 20:50:20 2026',
      command: 'node',
      rssBytes: 20_480 * 1024,
    });
    expect(rows[1]).toMatchObject({ pid: 502, startedAt: 'Wed 12 Aug 20:51:20 2026', command: 'workerd' });
  });
});

describe('isTrackedProcessCommand', () => {
  it('matches the executable rather than incidental argv text', () => {
    expect(isTrackedProcessCommand('/opt/homebrew/bin/node /workspace/vite.js')).toBe(true);
    expect(isTrackedProcessCommand('python3 worker.py')).toBe(true);
    expect(isTrackedProcessCommand('rg node_modules vite metro')).toBe(false);
  });
});

describe('redactProcessCommand', () => {
  it('removes credential flags, environment assignments and URL credentials', () => {
    const text = redactProcessCommand(
      'node worker.js --api-key fixture-key --password "fixture phrase" AUTH_TOKEN=fixture-token https://fixture-user:fixture-pass@example.test/api?token=fixture-query#fixture-fragment',
    );
    for (const secret of [
      'fixture-key',
      'fixture phrase',
      'fixture-token',
      'fixture-user',
      'fixture-pass',
      'fixture-query',
      'fixture-fragment',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('https://example.test/api');
    expect(text).toContain('[redacted]');
  });
  it.each([
    'node worker.js --authorization Bearer fixture-secret',
    'node worker.js -H "Authorization: Basic fixture-secret"',
    'node worker.js --header "Cookie: session=fixture-secret; other=value"',
    'node worker.js --header Cookie: session=fixture-secret; other=value',
    'node worker.js ws://example.test/socket?token=fixture-secret',
    'node worker.js postgres://user:fixture-secret@example.test/database',
    'node worker.js COOKIE=fixture-secret',
  ])('redacts credential forms in %s', (command) => {
    expect(redactProcessCommand(command)).not.toContain('fixture-secret');
  });
});

describe('HostProcessSamplerService', () => {
  it('coalesces overlapping ticks instead of spawning more process listers', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);
    let finish!: (rows: HostProcessSample[]) => void;
    const lister = vi.fn(
      () =>
        new Promise<HostProcessSample[]>((resolve) => {
          finish = resolve;
        }),
    );
    sampler.setProcessLister(lister);
    const first = sampler.sample(0);
    const second = sampler.sample(1);
    expect(first).toBe(second);
    expect(lister).toHaveBeenCalledOnce();
    finish([sample()]);
    await Promise.all([first, second]);
    expect(recorded).toHaveLength(1);
  });

  it('does not publish a sample that completes after stop', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);
    let finish!: (rows: HostProcessSample[]) => void;
    sampler.setProcessLister(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = sampler.sample(0);
    sampler.stop();
    finish([sample()]);
    await expect(pending).resolves.toBe(0);
    expect(recorded).toHaveLength(0);
  });

  it('redacts values before truncating stored command attributes', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);
    sampler.setProcessLister(async () => [
      sample({ command: `node ${'x'.repeat(100)} --api-key ${'fixture-secret'.repeat(100)}` }),
    ]);
    await sampler.sample(0);
    const command = String(recorded[0]?.[0]?.attributes?.command);
    expect(command).toContain('[redacted]');
    expect(command).not.toContain('fixture-secret');
    expect(command.length).toBeLessThanOrEqual(160);
  });
  it('records RSS on the first tick while waiting for a CPU delta', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);
    sampler.setProcessLister(async () => [sample({ cpuSeconds: 10 })]);

    const written = await sampler.sample(0);

    expect(written).toBe(1);
    expect(pointFor(recorded[0] ?? [], METRIC_RSS_BYTES)?.value).toBe(1024);
    expect(pointFor(recorded[0] ?? [], METRIC_CPU_PERCENT)).toBeUndefined();
  });

  it('turns a CPU-time delta into a share of one core', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 10;
    sampler.setProcessLister(async () => [sample({ cpuSeconds })]);

    await sampler.sample(0);
    // Five seconds of CPU across a ten second wall-clock tick is half a core.
    cpuSeconds = 15;
    await sampler.sample(TICK_MS);

    const cpu = pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT);
    expect(cpu?.value).toBeCloseTo(50);
    expect(cpu?.unit).toBe('percent');
    expect(cpu?.pid).toBe(100);
  });

  it('records memory alongside CPU and flags a genuine orphan', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 0;
    // ppid 1 with a process group whose leader (3799) is gone: a leak.
    sampler.setProcessLister(async () => [
      sample({ pid: 5864, pgid: 3799, cpuSeconds, ppid: 1, rssBytes: 4096, command: 'workerd serve' }),
    ]);

    await sampler.sample(0);
    cpuSeconds = 5;
    await sampler.sample(TICK_MS);

    const rss = pointFor(recorded.at(-1) ?? [], METRIC_RSS_BYTES);
    expect(rss?.value).toBe(4096);
    expect(rss?.attributes).toMatchObject({
      orphaned: true,
      command: 'workerd serve',
      ppid: 1,
      pgid: 3799,
      processStartedAt: 'Fri Aug 7 20:50:20 2026',
    });
  });

  it('does not call a daemon an orphan just because it sits at ppid 1', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 0;
    // The nx daemon and cmux both run this way; they lead their own group.
    sampler.setProcessLister(async () => [
      sample({ pid: 13531, pgid: 13531, ppid: 1, cpuSeconds, command: 'node nx' }),
    ]);

    await sampler.sample(0);
    cpuSeconds = 5;
    await sampler.sample(TICK_MS);

    expect(pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT)?.attributes).toMatchObject({ orphaned: false });
  });

  it('keeps enough argv to tell two node processes apart', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    const argv = `/Users/x/.nvm/versions/node/v24.15.0/bin/node ${'/very/long/path'.repeat(40)}/nx/daemon/start.js`;
    let cpuSeconds = 0;
    sampler.setProcessLister(async () => [sample({ cpuSeconds, command: argv })]);

    await sampler.sample(0);
    cpuSeconds = 5;
    await sampler.sample(TICK_MS);

    const command = pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT)?.attributes?.command as string;
    expect(command.length).toBeLessThanOrEqual(160);
    expect(command).toContain('bin/node');
  });

  it('drops a recycled pid instead of reporting a negative spike', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 100;
    sampler.setProcessLister(async () => [sample({ cpuSeconds })]);

    await sampler.sample(0);
    // The pid was reused, so its cumulative CPU went backwards.
    cpuSeconds = 1;
    const written = await sampler.sample(TICK_MS);

    expect(written).toBe(1);
    expect(pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT)).toBeUndefined();
    expect(pointFor(recorded.at(-1) ?? [], METRIC_RSS_BYTES)?.value).toBe(1024);
  });

  it('drops a recycled pid when its process start identity changes', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let current = sample({ cpuSeconds: 1, startedAt: 'Fri Aug 7 20:50:20 2026' });
    sampler.setProcessLister(async () => [current]);

    await sampler.sample(0);
    current = sample({ cpuSeconds: 5, startedAt: 'Fri Aug 7 20:51:20 2026' });
    const written = await sampler.sample(TICK_MS);

    expect(written).toBe(1);
    expect(pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT)).toBeUndefined();
    expect(pointFor(recorded.at(-1) ?? [], METRIC_RSS_BYTES)?.attributes?.processStartedAt).toBe(
      'Fri Aug 7 20:51:20 2026',
    );
  });

  it('ignores processes a developer cannot act on', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 0;
    sampler.setProcessLister(async () => [sample({ cpuSeconds, command: 'WindowServer' })]);

    await sampler.sample(0);
    cpuSeconds = 5;
    await sampler.sample(TICK_MS);

    expect(recorded).toHaveLength(0);
  });

  it('keeps idle-process RSS while leaving out CPU below the noise floor', async () => {
    const { service, recorded } = createMetricsStub();
    const sampler = new HostProcessSamplerService(service);

    let cpuSeconds = 0;
    sampler.setProcessLister(async () => [sample({ cpuSeconds })]);

    await sampler.sample(0);
    // 0.001s over 10s is 0.01% of a core.
    cpuSeconds = 0.001;
    const written = await sampler.sample(TICK_MS);

    expect(written).toBe(1);
    expect(pointFor(recorded.at(-1) ?? [], METRIC_CPU_PERCENT)).toBeUndefined();
    expect(pointFor(recorded.at(-1) ?? [], METRIC_RSS_BYTES)?.value).toBe(1024);
  });

  it('logs sampling failures in start() instead of swallowing them silently', async () => {
    const { service } = createMetricsStub();
    const errorLog = vi.fn();
    const sampler = new HostProcessSamplerService(service, {
      logger: {
        minimumLevel: 'info',
        isEnabled: () => true,
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: errorLog,
        fatal: vi.fn(),
      },
    });
    const failure = new Error('ps failed');
    sampler.setProcessLister(async () => {
      throw failure;
    });
    try {
      sampler.start(60_000);
      await vi.waitFor(() => {
        expect(errorLog).toHaveBeenCalledWith('Host process sample failed', { error: failure });
      });
    } finally {
      sampler.stop();
    }
  });
});
