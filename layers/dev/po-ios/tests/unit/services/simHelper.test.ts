import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { isIosError } from '../../../src/dataTypes/iosErrors';
import { createSimHelper } from '../../../src/services/simHelper';
import type { LineProcess } from '../../../src/services/simHelper/type';

interface FakeProcess extends LineProcess {
  readonly requests: Record<string, unknown>[];
  emit(line: string): void;
  exit(code: number | null): void;
  killed: boolean;
}

/** A helper process that answers through `respond`, or stays silent when it returns undefined. */
function fakeProcess(respond: (request: Record<string, unknown>) => unknown): FakeProcess {
  const lines: ((line: string) => void)[] = [];
  const exits: ((code: number | null) => void)[] = [];
  const process: FakeProcess = {
    requests: [],
    killed: false,
    write(line) {
      const request = JSON.parse(line) as Record<string, unknown>;
      process.requests.push(request);
      const reply = respond(request);
      if (reply !== undefined) queueMicrotask(() => process.emit(JSON.stringify(reply)));
    },
    onLine: (listener) => {
      lines.push(listener);
    },
    onExit: (listener) => {
      exits.push(listener);
    },
    async kill() {
      process.killed = true;
      process.exit(9);
    },
    emit: (line) => lines.forEach((listener) => listener(line)),
    exit: (code) => exits.forEach((listener) => listener(code)),
  };
  return process;
}

const UDID = '11111111-2222-3333-4444-555555555555';
const OBSERVATION = { screen: { width: 390, height: 844 }, elements: [], truncated: false };

function standard(request: Record<string, unknown>) {
  if (request.op === 'probe') return { id: request.id, ok: true, result: { protocolVersion: 2, missing: [] } };
  if (request.op === 'observe') return { id: request.id, ok: true, result: OBSERVATION };
  if (request.op === 'act')
    return { id: request.id, ok: false, error: { code: 'IOS_HELPER_UNAVAILABLE', message: 'no touch' } };
  if (request.op === 'forget') return { id: request.id, ok: true, result: {} };
  return undefined;
}

function setup(
  respond: (request: Record<string, unknown>) => unknown = standard,
  options: { timeoutMs?: number } = {},
) {
  const processes: FakeProcess[] = [];
  const binary = vi.fn(async (rebuild: boolean): Promise<string> => (rebuild ? '/bin/rebuilt' : '/bin/helper'));
  const developerDir = vi.fn(async () => '/Xcode.app/Contents/Developer');
  const helper = createSimHelper({
    invocation: { runExit: Effect.runPromiseExit },
    spawn: () => {
      const process = fakeProcess(respond);
      processes.push(process);
      return process;
    },
    binary,
    deviceSet: '/po/ios/devices',
    developerDir,
    timeoutMs: options.timeoutMs ?? 1000,
  });
  return { helper, processes, binary, developerDir };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('sim helper client', () => {
  it('reads trusted native input targets and carries app binding only on the private action', async () => {
    const { helper, processes } = setup((request) => {
      if (request.op === 'inputTarget') return { id: request.id, ok: true, result: { bundleId: 'com.example.app' } };
      if (request.op === 'act') return { id: request.id, ok: true, result: {} };
      return standard(request);
    });
    expect(await helper.inputTarget!(UDID)).toEqual({ bundleId: 'com.example.app' });
    await helper.act(UDID, { kind: 'type', text: 'synthetic', expectedBundleId: 'com.example.app' });
    expect(processes[0]!.requests.at(-1)).toMatchObject({ op: 'act', params: { expectedBundleId: 'com.example.app' } });
    await helper.dispose();
  });

  it.each([undefined, null, {}, { bundleId: '*' }, { bundleId: 'com.example.*' }, { bundleId: 42 }])(
    'refuses malformed native input targets without returning their contents',
    async (result) => {
      const { helper } = setup((request) =>
        request.op === 'inputTarget' ? { id: request.id, ok: true, result } : standard(request),
      );
      await expect(helper.inputTarget!(UDID)).rejects.toThrow('cannot identify the foreground app');
      await helper.dispose();
    },
  );

  it('starts one process, probes it, and sends requests with the device set and developer dir', async () => {
    const { helper, processes } = setup();
    expect(await helper.observe(UDID, {})).toEqual(OBSERVATION);
    expect(await helper.probe()).toEqual({ protocolVersion: 2, missing: [] });
    expect(processes).toHaveLength(1);
    expect(processes[0]!.requests.map((request) => request.op)).toEqual(['probe', 'observe']);
    expect(processes[0]!.requests[1]).toMatchObject({
      v: 2,
      udid: UDID,
      deviceSet: '/po/ios/devices',
      developerDir: '/Xcode.app/Contents/Developer',
      params: {},
    });
  });

  it('dispatches both requests before receiving replies and correlates them out of order', async () => {
    const sent = deferred();
    const { helper, processes } = setup((request) => {
      if (request.op === 'probe') return standard(request);
      if (request.udid === 'second') sent.resolve();
      return undefined;
    });
    await helper.probe();
    const first = helper.observe('first', {});
    const second = helper.observe('second', {});
    await sent.promise;
    const child = processes[0]!;
    expect(child.requests.slice(1).map((r) => r.udid)).toEqual(['first', 'second']);
    for (const request of child.requests.slice(1).reverse()) {
      child.emit(JSON.stringify({ id: request.id, ok: true, result: { ...OBSERVATION, label: request.udid } }));
    }
    await expect(first).resolves.toMatchObject({ label: 'first' });
    await expect(second).resolves.toMatchObject({ label: 'second' });
    await helper.dispose();
  });

  it('turns helper errors into IosErrors with their code', async () => {
    const { helper } = setup();
    const error = await rejection(helper.act(UDID, { kind: 'tap', x: 1, y: 2 }));
    expect(isIosError(error, 'IOS_HELPER_UNAVAILABLE')).toBe(true);
    const unknown = setup((request) =>
      request.op === 'probe'
        ? standard(request)
        : { id: request.id, ok: false, error: { code: 'WEIRD', message: 'odd' } },
    );
    expect(((await rejection(unknown.helper.observe(UDID, {}))) as Error).message).toMatch(
      /IOS_HELPER_UNAVAILABLE: WEIRD: odd/u,
    );
  });

  it('rebuilds once on a protocol mismatch, then gives up', async () => {
    let version = 1;
    const { helper, binary, processes } = setup((request) =>
      request.op === 'probe'
        ? { id: request.id, ok: true, result: { protocolVersion: version, missing: [] } }
        : standard(request),
    );
    await expect(helper.probe()).rejects.toThrow(/speaks protocol 1, not 2, even after a rebuild/u);
    expect(processes.map((process) => process.killed)).toEqual([true, true]);
    expect(binary.mock.calls).toEqual([[false], [true]]);
    version = 2;
    await expect(helper.probe()).resolves.toMatchObject({ protocolVersion: 2 });
  });

  it('shares a successful protocol rebuild with concurrent and later callers', async () => {
    let probes = 0;
    const { helper, processes } = setup((request) =>
      request.op === 'probe'
        ? { id: request.id, ok: true, result: { protocolVersion: ++probes === 1 ? 1 : 2, missing: [] } }
        : standard(request),
    );
    await Promise.all([helper.probe(), helper.probe()]);
    expect(await helper.observe(UDID, {})).toEqual(OBSERVATION);
    expect(processes).toHaveLength(2);
    expect(processes.map((process) => process.killed)).toEqual([true, false]);
    await helper.dispose();
  });

  it('stops a process whose probe is malformed instead of leaking it on retry', async () => {
    const { helper, processes } = setup((request) => ({ id: request.id, ok: true, result: {} }));
    await expect(helper.probe()).rejects.toThrow(/invalid probe/u);
    expect(processes[0]!.killed).toBe(true);
  });

  it('fails pending dispatch on disposal even when Xcode has not responded', async () => {
    const { helper, developerDir, processes } = setup();
    await helper.probe();
    const lookup = deferred<string>();
    developerDir.mockReturnValueOnce(lookup.promise);
    const outcome = rejection(helper.observe(UDID, {}));
    await vi.waitFor(() => expect(developerDir).toHaveBeenCalledTimes(2));
    await helper.dispose();
    expect(isIosError(await outcome, 'IOS_HELPER_UNAVAILABLE')).toBe(true);
    lookup.resolve('/Xcode');
    expect(processes[0]!.killed).toBe(true);
    expect(processes[0]!.requests.map((request) => request.op)).toEqual(['probe']);
  });

  it('does not spawn after disposal while its binary is still building', async () => {
    const { helper, binary, processes } = setup();
    const build = deferred<string>();
    binary.mockReturnValueOnce(build.promise);
    const outcome = rejection(helper.probe());
    await vi.waitFor(() => expect(binary).toHaveBeenCalledOnce());
    await helper.dispose();
    build.resolve('/bin/helper');
    expect(((await outcome) as Error).message).toMatch(/shut down/u);
    expect(processes).toHaveLength(0);
  });

  it('kills a silent process on timeout, restarts it, and stops after three starts in five minutes', async () => {
    const { helper, processes } = setup((request) => (request.op === 'probe' ? standard(request) : undefined), {
      timeoutMs: 20,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(isIosError(await rejection(helper.observe(UDID, {})), 'IOS_HELPER_UNAVAILABLE')).toBe(true);
    }
    expect(processes.map((process) => process.killed)).toEqual([true, true, true]);
    expect(((await rejection(helper.observe(UDID, {}))) as Error).message).toMatch(/restarted three times/u);
  });

  it('fails pending calls when the process exits, and starts afresh next time', async () => {
    const { helper, processes } = setup((request) => (request.op === 'probe' ? standard(request) : undefined));
    await helper.probe();
    const pending = helper.observe(UDID, {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    processes[0]!.exit(9);
    expect(((await rejection(pending)) as Error).message).toMatch(/exited \(code 9\)/u);
    await helper.probe();
    expect(processes).toHaveLength(2);
  });

  it('honours abort, ignores noise, forgets quietly and shuts down', async () => {
    const { helper, processes } = setup((request) =>
      request.op === 'probe' || request.op === 'forget' ? standard(request) : undefined,
    );
    await helper.forget(UDID); // not running yet: a no-op
    await helper.probe();
    processes[0]!.emit('not json');
    processes[0]!.emit('null');
    processes[0]!.emit('[]');
    processes[0]!.emit(JSON.stringify({ id: 999, ok: true }));
    const controller = new AbortController();
    const pending = helper.observe(UDID, {}, controller.signal);
    controller.abort(new Error('stop'));
    expect(await rejection(pending)).toEqual(new Error('stop'));
    await helper.forget(UDID);
    expect(processes[0]!.requests.map((request) => request.op)).toContain('forget');
    await helper.dispose();
    expect(processes[0]!.killed).toBe(true);
    expect(isIosError(await rejection(helper.probe()), 'IOS_HELPER_UNAVAILABLE')).toBe(true);
  });

  it('never dispatches an aborted action after a delayed Xcode lookup resolves', async () => {
    const { helper, processes, developerDir } = setup();
    await helper.probe();
    const lookup = deferred<string>();
    developerDir.mockReturnValueOnce(lookup.promise);
    const controller = new AbortController();
    const outcome = rejection(helper.act(UDID, { kind: 'tap', x: 1, y: 2 }, controller.signal));
    await vi.waitFor(() => expect(developerDir).toHaveBeenCalledTimes(2));
    controller.abort(new Error('cancelled'));
    expect(await outcome).toEqual(new Error('cancelled'));
    lookup.resolve('/Xcode.app/Contents/Developer');
    await helper.forget(UDID);
    expect(processes[0]!.requests.map((request) => request.op)).toEqual(['probe', 'forget']);
    await helper.dispose();
  });

  it('preserves dispatch order when Xcode lookup is delayed, including the forget barrier', async () => {
    const { helper, processes, developerDir } = setup();
    await helper.probe();
    const lookup = deferred<string>();
    developerDir.mockReturnValueOnce(lookup.promise);
    const action = rejection(helper.act(UDID, { kind: 'tap', x: 1, y: 2 }));
    await vi.waitFor(() => expect(developerDir).toHaveBeenCalledTimes(2));
    const forgotten = helper.forget(UDID);
    expect(processes[0]!.requests.map((request) => request.op)).toEqual(['probe']);
    lookup.resolve('/Xcode.app/Contents/Developer');
    await action;
    await forgotten;
    expect(processes[0]!.requests.map((request) => request.op)).toEqual(['probe', 'act', 'forget']);
    await helper.dispose();
  });

  it('waits for observed process death before restart or forget after a timeout', async () => {
    const { helper, processes } = setup((request) => (request.op === 'probe' ? standard(request) : undefined), {
      timeoutMs: 20,
    });
    await helper.probe();
    const old = processes[0]!;
    const death = deferred();
    vi.spyOn(old, 'kill').mockImplementation(() => {
      old.killed = true;
      return death.promise;
    });
    const outcome = rejection(helper.observe(UDID, {}));
    expect(isIosError(await outcome, 'IOS_HELPER_UNAVAILABLE')).toBe(true);
    let forgotten = false;
    const barrier = helper.forget(UDID).then(() => {
      forgotten = true;
    });
    const restarted = helper.probe();
    await Promise.resolve();
    expect(forgotten).toBe(false);
    expect(processes).toHaveLength(1);
    old.exit(9);
    death.resolve();
    await barrier;
    await restarted;
    expect(processes).toHaveLength(2);
    await helper.dispose();
  });
});
