import { Cause, Effect, Schedule } from 'effect';
import { Hex } from 'effect/encoding';

import { IosError } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import { createSimHelper } from '../simHelper';
import type { LineProcess, SimHelper } from '../simHelper/type';
import type { DeviceRunner, DeviceRunnerOptions } from './type';

const PORT = 47100;
const RUNNER_BUNDLE = 'ai.agimon.po.iosrunner';
const BUILD_TIMEOUT_MS = 300_000;
const RUN_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const unavailable = (reason: string) => new IosError({ code: 'IOS_HELPER_UNAVAILABLE', reason });

interface Session {
  readonly controller: AbortController;
  ready: Promise<SimHelper>;
  command?: Promise<void>;
  socket?: LineProcess;
  helper?: SimHelper;
  installed: boolean;
  exited: boolean;
  cleanup?: Promise<void>;
  stopping?: Promise<void>;
  cleanupError?: unknown;
}

/** Signed XCUITest sessions, one per leased physical device. Host access stays injected. */
export function createDeviceRunner(options: DeviceRunnerOptions): DeviceRunner {
  const sessions = new Map<string, Session>();
  const launched = new Map<string, Set<string>>();
  let disposed = false;
  const background = new Set<Promise<unknown>>();
  const supervise = (cleanup: Promise<void>, warning: string) => {
    const task = cleanup.catch(() => options.invocation.runExit(Effect.logWarning(warning)));
    background.add(task);
    void task.then(
      () => background.delete(task),
      () => background.delete(task),
    );
  };

  const uninstall = async (udid: string, session: Session) => {
    if (!session.installed) return;
    await options.uninstall(udid, `${RUNNER_BUNDLE}.${options.developmentTeam}.xctrunner`);
    session.installed = false;
  };

  const stopSession = (udid: string, session: Session): Promise<void> => {
    session.stopping ??= Promise.resolve()
      .then(async () => {
        session.controller.abort(unavailable('The device runner stopped.'));
        await session.socket?.kill();
        await session.command?.catch(() => undefined);
        await uninstall(udid, session);
        session.cleanupError = undefined;
        if (sessions.get(udid) === session) sessions.delete(udid);
      })
      .catch((error: unknown) => {
        session.cleanupError = error;
        session.stopping = undefined;
        throw error;
      });
    return session.stopping;
  };

  const clean = (udid: string, session: Session): Promise<void> => {
    session.cleanup ??= Promise.resolve()
      .then(async () => {
        session.controller.abort(unavailable('The device runner stopped.'));
        const helper = session.helper;
        session.helper = undefined;
        if (helper) await helper.dispose();
        await stopSession(udid, session);
      })
      .catch((error: unknown) => {
        session.cleanupError = error;
        session.cleanup = undefined;
        throw error;
      });
    return session.cleanup;
  };

  const forget = async (udid: string) => {
    launched.delete(udid);
    const session = sessions.get(udid);
    if (!session) return;
    session.controller.abort(unavailable('The device runner was released.'));
    await session.ready.catch(() => undefined);
    await clean(udid, session);
  };

  const start = async (udid: string, session: Session): Promise<SimHelper> => {
    const { signal } = session.controller;
    const deadline = new AbortController();
    const timeout = options.invocation
      .runExit(Effect.sleep(options.startupTimeoutMs ?? BUILD_TIMEOUT_MS + 120_000), { signal: deadline.signal })
      .then(() => {
        if (!deadline.signal.aborted) session.controller.abort(unavailable('The device runner startup timed out.'));
      });
    try {
      if (!options.developmentTeam?.trim()) {
        throw unavailable('Configure ios.device.developmentTeam before using accessibility on a physical device.');
      }
      signal.throwIfAborted();
      const directory = `${options.cacheRoot}/${crypto.randomUUID()}`;
      await options.files.createDir(directory);
      signal.throwIfAborted();
      const derived = `${directory}/build`;
      const resultBundle = `${directory}/run.xcresult`;
      const common = [
        'xcrun',
        'xcodebuild',
        '-project',
        `${options.sourceDirectory}/PoRunner.xcodeproj`,
        '-scheme',
        'PoRunner',
        '-configuration',
        'Release',
        '-destination',
        `id=${udid}`,
        '-derivedDataPath',
        derived,
        '-allowProvisioningUpdates',
        `DEVELOPMENT_TEAM=${options.developmentTeam}`,
        'CODE_SIGN_STYLE=Automatic',
        `PRODUCT_BUNDLE_IDENTIFIER=${RUNNER_BUNDLE}.${options.developmentTeam}`,
      ];
      const building = options.run([...common, 'build-for-testing'], { signal, timeoutMs: BUILD_TIMEOUT_MS });
      session.command = building.then(() => undefined);
      // Observe the build rejection here and in cleanup without creating an unhandled rejection.
      void session.command.catch(() => undefined);
      const built = await building;
      if (built.exitCode !== 0)
        throw unavailable(`The device runner failed to build:\n${(built.stderr || built.stdout).slice(-2000)}`);
      signal.throwIfAborted();
      const products = `${derived}/Build/Products`;
      const testRuns = (await options.files.list(products)).filter((name) => name.endsWith('.xctestrun'));
      signal.throwIfAborted();
      if (testRuns.length !== 1) throw unavailable('Expected one built XCUITest run configuration.');
      const token = Hex.encode(crypto.getRandomValues(new Uint8Array(32)));
      let host: string | undefined;
      let ready = false;
      let output = '';
      const status = (text: string) => {
        for (const line of text.split(/[\r\n]+/)) {
          if (!line.includes('po-runner:')) continue;
          const address = line.match(/\b169\.254\.(\d{1,3})\.(\d{1,3})\b/);
          if (address && Number(address[1]) <= 255 && Number(address[2]) <= 255) host = address[0];
          if (/po-runner: listener ready\b/.test(line)) ready = true;
        }
      };
      // test-without-building may install before reporting an error, so always uninstall after this point.
      session.installed = true;
      session.command = options
        .run(
          [
            'env',
            `TEST_RUNNER_PO_RUNNER_PORT=${String(PORT)}`,
            `TEST_RUNNER_PO_RUNNER_TOKEN=${token}`,
            'xcrun',
            'xcodebuild',
            'test-without-building',
            '-xctestrun',
            `${products}/${testRuns[0]}`,
            '-destination',
            `id=${udid}`,
            '-resultBundlePath',
            resultBundle,
          ],
          {
            signal,
            timeoutMs: RUN_TIMEOUT_MS,
            onOutput(text) {
              output = (output + text).slice(-16_384);
              status(output);
            },
          },
        )
        .then(
          (result) => {
            status(result.stdout);
            status(result.stderr);
            session.exited = true;
          },
          () => {
            session.exited = true;
          },
        );
      void session.command.then(() => {
        if (session.helper && !signal.aborted) {
          // A crash ends this runner, not the lease's knowledge of apps already launched.
          supervise(clean(udid, session), 'iOS device runner cleanup failed after xcodebuild exited.');
        }
      });
      const discover = Effect.gen(function* () {
        if (session.exited)
          return yield* Effect.fail(unavailable('xcodebuild exited before the device runner was ready.'));
        status(
          yield* Effect.tryPromise({
            try: () => options.readStatus(resultBundle),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        );
        return host && ready ? host : undefined;
      });
      const address = await invokeIos(
        options.invocation,
        Effect.repeat(discover, {
          schedule: Schedule.spaced(options.pollMs ?? 500),
          while: (value) => value === undefined,
        }),
        signal,
      );
      signal.throwIfAborted();
      if (!address) throw unavailable('The device runner is not ready.');
      const socket = await options.connect({ host: address, port: PORT, signal });
      session.socket = socket;
      const stopWire = () => stopSession(udid, session);
      const disconnected = () => {
        supervise(stopWire(), 'Failed to stop the iOS device runner after disconnect.');
      };
      signal.addEventListener('abort', disconnected, { once: true });
      socket.onExit(disconnected);
      signal.throwIfAborted();
      socket.write(token);
      let used = false;
      const wire: LineProcess = {
        onLine: (listener) => socket.onLine(listener),
        onExit: (listener) => socket.onExit(listener),
        kill: stopWire,
        write(line) {
          const request = JSON.parse(line) as { op: string; params: Record<string, unknown> };
          // The runner selects its target app from these for both observe and act; it reads no tree to act.
          if (request.op === 'observe' || request.op === 'act' || request.op === 'inputTarget') {
            request.params.bundleIds = [...(launched.get(udid) ?? [])];
          }
          socket.write(JSON.stringify(request));
        },
      };
      const helper = createSimHelper({
        invocation: options.invocation,
        binary: async () => {
          signal.throwIfAborted();
          if (used) throw unavailable('The device runner disconnected; release and acquire the device again.');
          used = true;
          return 'device-runner';
        },
        spawn: () => wire,
        deviceSet: '',
        developerDir: options.developerDir,
        timeoutMs: options.startupTimeoutMs,
      });
      session.helper = helper;
      await helper.probe(signal);
      signal.throwIfAborted();
      if (session.exited) throw unavailable('xcodebuild exited during the device runner handshake.');
      return {
        probe: (requestSignal) => helper.probe(requestSignal),
        observe: (target, limits, requestSignal) => helper.observe(target, limits, requestSignal),
        act: (target, action, requestSignal) => helper.act(target, action, requestSignal),
        inputTarget: (target, requestSignal) => helper.inputTarget!(target, requestSignal),
        forget: async () => forget(udid),
        dispose: async () => forget(udid),
      };
    } catch (error) {
      await clean(udid, session);
      throw error;
    } finally {
      deadline.abort();
      await timeout;
    }
  };

  const service: DeviceRunner = {
    get(udid, signal) {
      if (disposed) return Promise.reject(unavailable('The device runner service is shut down.'));
      if (signal?.aborted) return Promise.reject(signal.reason);
      const existing = sessions.get(udid);
      if (existing?.cleanupError !== undefined) return Promise.reject(existing.cleanupError);
      if (existing?.cleanup) return existing.cleanup.then(() => service.get(udid, signal));
      if (existing?.stopping) return existing.stopping.then(() => service.get(udid, signal));
      if (existing) return existing.ready;
      const controller = new AbortController();
      const aborted = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', aborted, { once: true });
      const session: Session = {
        controller,
        ready: undefined as unknown as Promise<SimHelper>,
        installed: false,
        exited: false,
      };
      sessions.set(udid, session);
      session.ready = start(udid, session).finally(() => signal?.removeEventListener('abort', aborted));
      return session.ready;
    },
    trackLaunched(udid, bundleId) {
      if (disposed) return;
      const apps = launched.get(udid) ?? new Set<string>();
      apps.delete(bundleId);
      apps.add(bundleId);
      launched.set(udid, apps);
    },
    forget,
    async dispose() {
      disposed = true;
      const results = await Promise.allSettled([...sessions.keys()].map(forget));
      await Promise.allSettled(background);
      launched.clear();
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
  return service;
}
