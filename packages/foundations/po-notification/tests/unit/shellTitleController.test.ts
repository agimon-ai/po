import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMainThreadTitleController, createWorkerTitleController } from '../../src/services/shellTitleController';

const TITLE_FRAME_INTERVAL_MS = 80;

type ShellTitleWorkerHandle = NonNullable<ReturnType<NonNullable<PoWorkerThreadsService['startShellTitle']>>>;

interface FakeWorker {
  emitError(error: Error): void;
  emitExit(code: number): void;
  postMessage: ReturnType<typeof vi.fn<ShellTitleWorkerHandle['postMessage']>>;
  unref: ReturnType<typeof vi.fn<ShellTitleWorkerHandle['unref']>>;
}

function createFakeWorkerThreads(options: { throwOnStart?: boolean } = {}) {
  const instances: FakeWorker[] = [];
  const workerThreads: Pick<PoWorkerThreadsService, 'startShellTitle'> = {
    startShellTitle({ onError, onExit }) {
      if (options.throwOnStart) throw new Error('Workers unavailable');
      const worker: FakeWorker = {
        emitError: onError,
        emitExit: onExit,
        postMessage: vi.fn<ShellTitleWorkerHandle['postMessage']>(),
        unref: vi.fn<ShellTitleWorkerHandle['unref']>(),
      };
      instances.push(worker);
      return worker;
    },
  };
  return { workerThreads, instances };
}

describe('shell title controller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('runs title animation commands through an unreferenced host worker', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();

    controller.set('π - task', write);
    controller.start('π - task', write);
    controller.stop('π - task', write);
    controller.dispose('π - task', write);

    expect(worker?.unref).toHaveBeenCalledOnce();
    expect(worker?.postMessage.mock.calls).toEqual([
      [{ action: 'set', title: 'π - task' }],
      [{ action: 'start', title: 'π - task' }],
      [{ action: 'stop', title: 'π - task' }],
      [{ action: 'dispose', title: 'π - task' }],
    ]);
    expect(write).not.toHaveBeenCalled();
  });

  it('uses the main-thread fallback when no worker service is provided', () => {
    const controller = createWorkerTitleController();
    const write = vi.fn();

    controller.start('π - task', write);
    expect(write).toHaveBeenLastCalledWith('⠋ π - task');

    vi.advanceTimersByTime(TITLE_FRAME_INTERVAL_MS);
    expect(write).toHaveBeenLastCalledWith('⠙ π - task');

    controller.stop('π - task', write);
    expect(write).toHaveBeenLastCalledWith('π - task');
  });

  it('uses the main-thread fallback when workers are unavailable', () => {
    const { workerThreads } = createFakeWorkerThreads({ throwOnStart: true });
    const controller = createWorkerTitleController(workerThreads);
    const write = vi.fn();

    controller.start('π - task', write);
    expect(write).toHaveBeenLastCalledWith('⠋ π - task');

    vi.advanceTimersByTime(TITLE_FRAME_INTERVAL_MS);
    expect(write).toHaveBeenLastCalledWith('⠙ π - task');

    controller.stop('π - task', write);
    expect(write).toHaveBeenLastCalledWith('π - task');
  });

  it('replays the last command on the main thread if the worker fails', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();

    controller.set('π - task', write);
    worker?.emitError(new Error('Worker failed'));

    expect(write).toHaveBeenCalledWith('π - task');
  });

  it('ignores a worker failure before the first command and then uses the fallback', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();

    worker?.emitError(new Error('Worker failed during startup'));
    expect(write).not.toHaveBeenCalled();

    controller.set('π - task', write);
    worker?.emitExit(1);
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith('π - task');
  });

  it('falls back when posting to the worker fails', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();
    worker?.postMessage.mockImplementation(() => {
      throw new Error('Worker closed');
    });

    controller.dispose('π - task', write);

    expect(write).toHaveBeenCalledWith('π - task');
  });

  it('falls back when the worker exits unexpectedly', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();

    controller.set('π - task', write);
    worker?.emitExit(1);

    expect(write).toHaveBeenCalledWith('π - task');
  });

  it('keeps using the worker after it exits cleanly', () => {
    const { workerThreads, instances } = createFakeWorkerThreads();
    const controller = createWorkerTitleController(workerThreads);
    const worker = instances[0];
    const write = vi.fn();

    controller.dispose('π - task', write);
    worker?.emitExit(0);

    expect(write).not.toHaveBeenCalled();
  });
  it('restarts the animation from the first frame after a stop', () => {
    const controller = createMainThreadTitleController();
    const write = vi.fn();

    controller.start('π - first', write);
    vi.advanceTimersByTime(TITLE_FRAME_INTERVAL_MS);
    expect(write).toHaveBeenLastCalledWith('⠙ π - first');

    controller.stop('π - first', write);
    controller.start('π - second', write);

    expect(write).toHaveBeenLastCalledWith('⠋ π - second');
  });

  it('supports one-shot and disposal updates without a worker', () => {
    const controller = createMainThreadTitleController();
    const write = vi.fn();

    controller.set('π - first', write);
    controller.dispose('π - done', write);

    expect(write.mock.calls).toEqual([['π - first'], ['π - done']]);
  });
});
