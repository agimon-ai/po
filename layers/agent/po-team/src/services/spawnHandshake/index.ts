import { Deferred, Duration, Effect, Exit, Option } from 'effect';

import { PoTeamOperationError } from '../../dataTypes/teamErrors';
import type { ExternalProcessEndpoint, ExternalRunnerMessage } from '../externalProcessIpc';
import { parseExternalRunnerMessage } from '../externalProcessIpc';
import { runTeamEffect, type TeamInvocation } from '../runWithConcurrency';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface SpawnHandshakeOptions {
  /** Bounded parent-child process IPC endpoint for this runner. */
  child: ExternalProcessEndpoint;
  /** Exact run identity accepted from the child. */
  runId: string;
  /** Exact session scope accepted from the child. */
  scopeKey: string;
  timeoutMs?: number;
}

export type SpawnHandshakeOutcome =
  | { status: 'signalled' }
  | { status: 'failed'; error: string }
  | { status: 'timed-out' };

export interface SpawnHandshakeWait {
  promise: Promise<SpawnHandshakeOutcome>;
  /** Reject early and tear down. */
  cancel: (reason: string) => void;
}

export type SpawnHandshakeContract = {
  waitForHandshake(options: SpawnHandshakeOptions): SpawnHandshakeWait;
};

export class SpawnHandshake implements SpawnHandshakeContract {
  protected readonly defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS;

  constructor(private readonly invocation?: TeamInvocation) {}

  waitForHandshake(options: SpawnHandshakeOptions): SpawnHandshakeWait {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const deferred = Deferred.makeUnsafe<SpawnHandshakeOutcome, PoTeamOperationError>();
    let settled = false;
    let removeMessage: (() => void) | undefined;

    const cleanup = (): void => {
      removeMessage?.();
      removeMessage = undefined;
    };

    const settle = (outcome: SpawnHandshakeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      Deferred.doneUnsafe(deferred, Exit.succeed(outcome));
    };

    removeMessage = options.child.onMessage((raw) => {
      const message: ExternalRunnerMessage | undefined = parseExternalRunnerMessage(raw, {
        runId: options.runId,
        scopeKey: options.scopeKey,
      });
      if (!message) return;
      if (message.kind === 'ready') settle({ status: 'signalled' });
      else if (message.kind === 'error') settle({ status: 'failed', error: message.error });
    });

    const promise = runTeamEffect(
      Deferred.await(deferred).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map((outcome) => (Option.isSome(outcome) ? outcome.value : ({ status: 'timed-out' } as const))),
        Effect.ensuring(
          Effect.sync(() => {
            if (!settled) settled = true;
            cleanup();
          }),
        ),
      ),
      this.invocation,
    ).catch((error) => {
      throw error instanceof PoTeamOperationError ? error.cause : error;
    });

    return {
      promise,
      cancel: (reason: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        Deferred.doneUnsafe(deferred, Exit.fail(new PoTeamOperationError({ cause: new Error(reason) })));
      },
    };
  }
}
