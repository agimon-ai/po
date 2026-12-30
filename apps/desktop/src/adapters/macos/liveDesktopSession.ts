import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

import { Cause, Context, Deferred, Duration, Effect, Exit, References } from 'effect';

import { ComputerUseBackendError } from '../../dataTypes/computerUseErrors';
import { DesktopLifecycleFailure } from '../../dataTypes/desktopErrors';

const desktopLogContext = Context.make(References.MinimumLogLevel, 'Info');

async function runPreservingError<A>(effect: Effect.Effect<A, DesktopLifecycleFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause);
  throw failure instanceof DesktopLifecycleFailure ? failure.original : failure;
}
import { record } from '../../services/liveDesktopValidation';
import type { LiveEvent } from '../../types/computerUse';

/** Why the Mac refused to start sharing, in words the person can act on. */
const START_REFUSALS: Record<string, string> = {
  stale_request: 'This Mac does not allow sharing that window.',
  target_changed: 'The window moved, changed or is partly off screen. Put it fully on one screen, then share it again.',
  display_changed: 'The display changed. Choose what to share again.',
  permission_lost: 'macOS is not allowing it. Check Accessibility, Screen Recording and Input Monitoring for Po.',
  filter_uncertain: 'macOS could not start the screen capture.',
};

// Session input and replies use NDJSON. Frames never enter that channel.
export function startLiveSession(
  executable: string,
  sessionId: string,
  grantId: string,
  recorded: boolean,
  onEvent: (value: LiveEvent) => void,
) {
  const child = spawn(executable, ['session'], { stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
  const pending = new Map<
    string,
    { method: string; resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  let next = 0,
    closing = false,
    exited = false,
    epoch = 1;
  let text = '';
  function clear() {
    text = '';
    for (const rpc of pending.values()) rpc.reject(new Error('Desktop session interrupted.'));
    pending.clear();
  }
  function fail() {
    if (closing) return;
    closing = true;
    clear();
    onEvent({ grantId, epoch, event: 'error' });
  }
  const exitDeferred = Deferred.makeUnsafe<void>();
  {
    const done = () => {
      exited = true;
      Deferred.doneUnsafe(exitDeferred, Exit.void);
      if (!closing) fail();
    };
    child.once('exit', done);
    child.once('close', clear);
    child.on('error', () => {
      if (child.pid === undefined) done();
      else fail();
    });
  }
  async function wait(ms: number) {
    if (exited) return true;
    await Effect.runPromise(Effect.raceFirst(Deferred.await(exitDeferred), Effect.sleep(Duration.millis(ms))));
    return exited;
  }
  async function terminate() {
    closing = true;
    clear();
    if (!exited) {
      child.kill('SIGTERM');
      if (!(await wait(200))) {
        child.kill('SIGKILL');
        return await wait(1500);
      }
    }
    return true;
  }
  const frames = child.stdio[3];
  if (!(frames instanceof Readable)) throw new Error('Missing Live frame pipe.');
  // Recording authorizes a local artifact, not unsolicited provider frames.
  frames.on('error', fail).on('data', (chunk: Buffer) => {
    chunk.fill(0);
  });
  child.stdin!.on('error', fail);
  child
    .stdout!.setEncoding('utf8')
    .on('error', fail)
    .on('data', (chunk: string) => {
      if (exited && !closing) return;
      try {
        text += chunk;
        if (text.length > 8 * 1024 * 1024) return fail();
        let end: number;
        while ((end = text.indexOf('\n')) >= 0) {
          const message = record(JSON.parse(text.slice(0, end)));
          text = text.slice(end + 1);
          if (!message) return fail();
          if (typeof message.event === 'string') {
            if (
              message.grantId !== grantId ||
              typeof message.epoch !== 'number' ||
              !Number.isSafeInteger(message.epoch)
            )
              return fail();
            if (!closing && message.epoch >= epoch) {
              epoch = message.epoch;
              onEvent({ grantId, epoch, event: message.event });
            }
            continue;
          }
          if (typeof message.id !== 'string') return fail();
          const rpc = pending.get(message.id);
          if (!rpc) continue;
          if (message.ok === true) {
            const e = record(message.result)?.epoch;
            if (typeof e === 'number' && Number.isSafeInteger(e)) epoch = Math.max(epoch, e);
            rpc.resolve(message.result);
          } else {
            const error = record(message.error),
              code = error?.code,
              details = record(error?.details);
            if (
              (code === 'action_refused' || code === 'app_reply_timeout') &&
              typeof details?.sequence === 'number' &&
              Number.isSafeInteger(details.sequence)
            ) {
              rpc.reject(
                new ComputerUseBackendError({
                  code,
                  message:
                    code === 'app_reply_timeout'
                      ? 'The application did not reply in time.'
                      : 'The application refused the action.',
                  details: { sequence: details.sequence },
                }),
              );
              continue;
            }
            const safe = code === 'stale_request' || code === 'fence_rejected' || code === 'unsupported_action';
            rpc.reject(
              new ComputerUseBackendError({
                code: safe ? code : 'outcome_uncertain',
                message:
                  (rpc.method === 'hello' && typeof code === 'string' ? START_REFUSALS[code] : undefined) ??
                  'Live Desktop request failed.',
                ...(safe && details?.preExecution === true ? { details: { preExecution: true } } : {}),
              }),
            );
          }
        }
      } catch {
        Effect.runSyncWith(desktopLogContext)(Effect.logWarning('Invalid Live Desktop response.'));
        fail();
      }
    });
  async function call(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (exited || closing) throw new Error('Live session unavailable.');
    if (method === 'shutdown') closing = true;
    const id = String(++next);
    return await runPreservingError(
      Effect.callback<unknown, DesktopLifecycleFailure>((resume) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          pending.delete(id);
        };
        const abort = () => {
          if (method === 'act' && !exited) child.kill('SIGKILL');
          pending.get(id)?.reject(new Error('Live session cancelled.'));
          fail();
        };
        pending.set(id, {
          method,
          resolve: (result) => {
            cleanup();
            resume(Effect.succeed(result));
          },
          reject: (original) => {
            cleanup();
            resume(Effect.fail(new DesktopLifecycleFailure({ original })));
          },
        });
        const timer = setTimeout(abort, 15000);
        signal?.addEventListener('abort', abort, { once: true });
        child.stdin!.write(
          JSON.stringify({ id, method, params: { ...params, grantId, helperDeadline: Date.now() + 15000 } }) + '\n',
        );
        return Effect.sync(cleanup);
      }),
    );
  }
  return { sessionId, grantId, recorded, call, terminate };
}
