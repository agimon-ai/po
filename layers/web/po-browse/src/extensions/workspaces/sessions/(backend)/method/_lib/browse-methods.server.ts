/**
 * Frame, snapshot and close calls for the live tab. All run in the session's own
 * server: the owner is `po-<sessionId>` and snapshots land in the session's
 * artifacts or working directory, both from the host context, never from the caller.
 * Remote paired devices may call them (the product decision for this view).
 */
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, type Context, type Path } from 'effect';
import { Base64 } from 'effect/encoding';

import { DISMISS_IDENTITIES_EVENT } from '../../../../../../constants/poBrowse';
import { IdentityControlFailure } from '../../../../../../dataTypes/browseErrors';
import {
  browseCloseMethod,
  browseFrameMethod,
  browseInteractMethod,
  browseRelaunchMethod,
  browseSleepMethod,
  browseSnapshotMethod,
} from '../../../../../../schemas/browseMethods';
import { runProvider } from '../../../../../../services/browseRuntime';
import type { DaemonClient } from '../../../../../../services/daemonClient';
import {
  NO_SCREEN_MESSAGE,
  SHARED_BROWSER_MESSAGE,
  type IdentityControls,
} from '../../../../../../services/identityControls';
import { writeArtifactSnapshot, writeSnapshot } from '../../../../../../services/snapshotFiles';

function sessionOf(host: PoServerHostService): { sessionId: string; owner: string; cwd: string } {
  const { sessionId, cwd } = host.context;
  if (!sessionId || !cwd) throw new Error('Browser views need a session host.');
  return { sessionId, owner: `po-${sessionId}`, cwd };
}

/** The tab id is the runtime's opaque page id; ownership is checked by the reader. */
export function createBrowseFrameMethod(host: PoServerHostService, client: DaemonClient) {
  const encodedFrames = new WeakMap<Uint8Array, { readonly contentType: string; readonly src: string }>();
  return defineServerMethod(browseFrameMethod, async ({ tabId, since }, caller) => {
    const { owner } = sessionOf(host);
    const frame = await client.fetchFrame(owner, tabId, 'jpeg', since, caller?.signal);
    if (frame.state !== 'ok') return frame;
    // SessionView shares immutable JPEG bytes, but must still authorize each read.
    let encoded = encodedFrames.get(frame.bytes);
    if (!encoded || encoded.contentType !== frame.contentType) {
      encoded = {
        contentType: frame.contentType,
        src: `data:${frame.contentType};base64,${Base64.encode(frame.bytes)}`,
      };
      encodedFrames.set(frame.bytes, encoded);
    }
    return {
      state: 'ok' as const,
      src: encoded.src,
      ...(frame.seq === undefined ? {} : { seq: frame.seq }),
    };
  });
}

/** The person's own input on a tab this session owns; the reader checks ownership and bounds. */
export function createBrowseInteractMethod(host: PoServerHostService, client: DaemonClient) {
  return defineServerMethod(browseInteractMethod, async ({ tabId, action }, caller) => {
    const { owner } = sessionOf(host);
    return client.interact(owner, tabId, action, caller?.signal);
  });
}

const SNAPSHOT_FAILURE: Record<'closed' | 'timeout' | 'error', string> = {
  closed: 'This tab has closed.',
  timeout: 'The browser did not answer in time. Try again.',
  error: 'Po could not capture this tab.',
};

/** Snapshots land in the session's artifact `screenshots/` when it has one, else under the working directory. */
export function createBrowseSnapshotMethod(
  fs: FileSystem | (() => FileSystem | undefined),
  paths: Path.Path,
  host: PoServerHostService,
  client: DaemonClient,
  screenshotsDir: () => Promise<string | undefined> = async () => undefined,
) {
  return defineServerMethod(browseSnapshotMethod, ({ tabId, identity, host: pageHost }, caller) =>
    runProvider(
      Effect.gen(function* () {
        const { owner, cwd } = sessionOf(host);
        const frame = yield* Effect.tryPromise({
          try: () => client.fetchFrame(owner, tabId, 'png'),
          catch: (cause) => new Cause.UnknownError(cause),
        });
        if (frame.state === 'unchanged') return { ok: false as const, message: SNAPSHOT_FAILURE.error };
        if (frame.state !== 'ok') return { ok: false as const, message: SNAPSHOT_FAILURE[frame.state] };
        // The message can quote a filesystem path; keep it out of the reply.
        const hostFs = typeof fs === 'function' ? fs() : fs;
        if (!hostFs) return { ok: false as const, message: 'Po could not save the snapshot.' };
        return yield* Effect.tryPromise({ try: screenshotsDir, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
          Effect.flatMap((dir) =>
            Effect.tryPromise({
              try: () =>
                dir === undefined
                  ? writeSnapshot(hostFs, paths, cwd, identity, pageHost, frame.bytes)
                  : writeArtifactSnapshot(hostFs, paths, dir, pageHost, frame.bytes),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
          ),
          Effect.match({
            onSuccess: (path) => ({ ok: true as const, path }),
            onFailure: () => ({ ok: false as const, message: 'Po could not save the snapshot.' }),
          }),
        );
      }),
      caller?.signal,
    ),
  );
}

/**
 * Sequential on purpose: each close may run the browser's last-page policy. Dismissal goes
 * out after the tabs close, so a poll racing the close cannot bring the browser back.
 */
export function createBrowseCloseMethod(host: PoServerHostService, client: DaemonClient) {
  return defineServerMethod(browseCloseMethod, ({ tabIds, identityIds }, caller) =>
    runProvider(
      Effect.gen(function* () {
        const { sessionId, owner } = sessionOf(host);
        let closed = 0;
        for (const tabId of tabIds) {
          if (
            yield* Effect.tryPromise({
              try: () => client.closePage(owner, tabId),
              catch: (cause) => new Cause.UnknownError(cause),
            })
          )
            closed += 1;
        }
        if (identityIds?.length) {
          host.context.directEvents?.publish(DISMISS_IDENTITIES_EVENT, sessionId, identityIds);
        }
        return { closed };
      }),
      caller?.signal,
    ),
  );
}

/** A browser launch can take a while; past this the person sees a failure rather than a spinner. */
const IDENTITY_TIMEOUT_MS = 60_000;
/** Sanitize before the failure reaches the span's Exit. Never retain the driver error or its cause. */
function safeMessage(error: unknown, fallback: string): string {
  try {
    const message = error instanceof Error ? error.message : '';
    if (message === SHARED_BROWSER_MESSAGE || message === NO_SCREEN_MESSAGE) return message;
  } catch {
    // Even reading a thrown object's message can throw.
  }
  return fallback;
}

async function outcome(
  work: (signal: AbortSignal) => Promise<void>,
  fallback: string,
  operation: 'sleep' | 'relaunch',
  callerSignal?: AbortSignal,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const task = Effect.tryPromise({
    try: work,
    catch: (error) => new IdentityControlFailure({ message: safeMessage(error, fallback) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: IDENTITY_TIMEOUT_MS,
      orElse: () => Effect.fail(new IdentityControlFailure({ message: fallback })),
    }),
    Effect.onExit((exit) => Effect.annotateCurrentSpan('browse.ok', Exit.isSuccess(exit))),
  );
  const program = Effect.withSpan(task, 'po_browse.identity_control', {
    attributes: { 'browse.operation': operation },
    captureStackTrace: false,
  });
  try {
    const exit = invocation
      ? await invocation.runExit(program, { signal: callerSignal })
      : await runProvider(Effect.exit(program), callerSignal);
    if (Exit.isSuccess(exit)) return { ok: true };
    const [reason] = exit.cause.reasons;
    if (
      exit.cause.reasons.length === 1 &&
      reason &&
      Cause.isFailReason(reason) &&
      reason.error instanceof IdentityControlFailure
    ) {
      return { ok: false, message: reason.error.message };
    }
  } catch {
    // A runner failure must not leak or replay the work in a different runtime.
  }
  return { ok: false, message: fallback };
}

/** The root builds identity controls only for a session, the same condition `sessionOf` checks. */
function controlsOf(host: PoServerHostService, identities: IdentityControls | undefined): IdentityControls {
  sessionOf(host);
  if (!identities) throw new Error('Browser views need a session host.');
  return identities;
}

export function createBrowseSleepMethod(
  host: PoServerHostService,
  identities: IdentityControls | undefined,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
) {
  return defineServerMethod(browseSleepMethod, ({ profileName }, caller) => {
    const controls = controlsOf(host, identities);
    return outcome(
      (signal) => controls.sleep(profileName, signal),
      'Po could not put this browser to sleep.',
      'sleep',
      caller.signal,
      invocation,
    );
  });
}

export function createBrowseRelaunchMethod(
  host: PoServerHostService,
  identities: IdentityControls | undefined,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
) {
  return defineServerMethod(browseRelaunchMethod, ({ profileName, headless, urls }, caller) => {
    const controls = controlsOf(host, identities);
    return outcome(
      (signal) => controls.relaunch(profileName, headless, urls, signal),
      'Po could not reopen this browser.',
      'relaunch',
      caller.signal,
      invocation,
    );
  });
}
