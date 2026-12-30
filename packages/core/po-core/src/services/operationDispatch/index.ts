import { Effect, Exit } from 'effect';

import { OperationExecutionFailure } from '../../dataTypes/operationDispatchErrors';
import { PO_APPROVAL_TEXT_LIMITS } from '../../schemas/approval';
import type { PoOperationApproval, PoOperationOutcome, PoOperationRunResult } from '../../schemas/operationHook';
import { gateApproval } from '../approvalGate';
import { consumeLiveRetry } from '../approvalSettlement';
import { singleFailure } from '../effectBoundary';
import type { GrantKey } from '../grantLedger/type';
import { sha256 } from '../runtimeIdentity';
import type { OperationDispatchInput } from './type';
export type { OperationDispatchInput, OperationHookEntry } from './type';

/** Never calls getters or toJSON, and never traverses a live handle's prototype. */
function observeArgs(
  args: readonly unknown[],
  strict = false,
  onMissing?: (textLimit: boolean) => void,
): readonly unknown[] {
  let remaining = 2000;
  let characters = 68 * 1024; // An approval can display 64 KiB of exact text plus its surrounding arguments.
  const seen = new Set<object>();
  const missing = (kind: string, textLimit = false): string => {
    onMissing?.(textLimit);
    if (strict) throw new Error(`Invalid operation argument patch: ${kind}`);
    return `[operation:${kind}]`;
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (--remaining < 0 || depth > 8) return missing('limit');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (strict && value.startsWith('[operation:')) return missing('observation placeholder');
      if (value.length > characters) return missing('limit', true);
      characters -= value.length;
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object') return missing(typeof value);
    if (seen.has(value)) return missing('cycle');
    let prototype: unknown;
    try {
      prototype = Object.getPrototypeOf(value);
    } catch {
      return missing('uninspectable');
    }
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return missing('handle');
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const result: unknown[] = [];
        for (const key of Object.keys(value)) {
          if (remaining < 0) {
            missing('limit');
            break;
          }
          if (key.length > characters) {
            missing('limit', true);
            continue;
          }
          characters -= key.length;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          const item = descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : missing('accessor');
          Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
        }
        return result;
      }
      // Plain objects observe shallow short scalars before large strings and nested containers so
      // path/target fields survive oversized payload siblings while keeping original key order.
      const observed = new Map<string, unknown>();
      const deferred: { key: string; descriptor: PropertyDescriptor | undefined }[] = [];
      const orderedKeys: string[] = [];
      for (const key of Object.keys(value)) {
        if (remaining - deferred.length < 0) {
          missing('limit');
          break;
        }
        if (key.length > characters) {
          missing('limit', true);
          continue;
        }
        characters -= key.length;
        orderedKeys.push(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
          descriptor &&
          'value' in descriptor &&
          (descriptor.value === null ||
            typeof descriptor.value === 'boolean' ||
            (typeof descriptor.value === 'number' && Number.isFinite(descriptor.value)) ||
            (typeof descriptor.value === 'string' && descriptor.value.length <= 4096))
        ) {
          observed.set(key, visit(descriptor.value, depth + 1));
        } else {
          deferred.push({ key, descriptor });
        }
      }
      for (const { key, descriptor } of deferred) {
        const item =
          remaining < 0
            ? missing('limit')
            : descriptor && 'value' in descriptor
              ? visit(descriptor.value, depth + 1)
              : missing('accessor');
        observed.set(key, item);
      }
      const result: Record<string, unknown> = {};
      for (const key of orderedKeys) {
        Object.defineProperty(result, key, {
          value: observed.get(key),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    } catch (error) {
      if (strict) throw error instanceof Error ? error : new Error(String(error));
      return missing('uninspectable');
    } finally {
      seen.delete(value);
    }
  };
  return visit(args, 0) as readonly unknown[];
}

/**
 * Runs every `operation_before` hook, then at most one approval, then the call, then every `operation_after` hook.
 * A block from any hook wins before any approval is asked, so an error is never overridden by a person.
 */
export async function dispatchOperation<T>(input: OperationDispatchInput<T>): Promise<PoOperationRunResult<T>> {
  const { hooks, ledger, sessionId, signal } = input;
  signal?.throwIfAborted();
  const live = input.call.liveApproval && Object.freeze({ ...input.call.liveApproval });
  // Hooks see the scope, never the capability that consumes a spent grant.
  const call = live ? { ...input.call, liveApproval: Object.freeze({ ...live, receipt: undefined }) } : input.call;
  const refused = {
    status: 'blocked',
    code: 'operation/live-verification-failed',
    reason: 'Live approval no longer matches. Nothing ran.',
    notes: [],
  } as const;
  if (
    live &&
    (!live.liveFenceId.trim() ||
      !/^po-live-pin-v1:[a-f0-9]{64}$/u.test(live.approvalScope) ||
      !Number.isSafeInteger(live.firstDeadlineAt) ||
      live.firstDeadlineAt <= Date.now() ||
      live.firstDeadlineAt > Date.now() + 60_000 ||
      call.approvedCall)
  )
    return refused;
  if (!live && hooks.length === 0) return { status: 'executed', value: await input.perform(call.args), notes: [] };
  const review = live || input.review === undefined ? {} : { review: input.review };
  const lint = live || input.lint === undefined ? {} : { lint: input.lint };
  const notes: string[] = [];
  // By owner: a package's `operation_after` reads what its own `operation_before` returned.
  const metas = new Map<string, Readonly<Record<string, unknown>>>();
  const approvals: { readonly owner: string; readonly approval: PoOperationApproval }[] = [];
  let lossy = false;
  let args = observeArgs(call.args, false, () => {
    lossy = true;
  });
  let executableArgs = call.args;
  let patched = false;
  let argsLocked = false;

  const after = async (
    outcome: PoOperationOutcome,
    result?: unknown,
    pendingApproval?: { readonly owner: string; readonly approvalId: string; readonly pin: string },
  ) => {
    let value = result;
    let failure: string | undefined;
    let failureCode: string | undefined;
    let terminate = false;
    for (const hook of hooks) {
      if (hook.event !== 'operation_after') continue;
      try {
        const beforeMeta = metas.get(hook.owner);
        const ownerPending =
          pendingApproval !== undefined && pendingApproval.owner === hook.owner
            ? { approvalId: pendingApproval.approvalId, pin: pendingApproval.pin }
            : undefined;
        const patch = await hook.handle({
          ...call,
          args: observeArgs(args),
          outcome,
          ...(outcome === 'executed' ? { result: value } : {}),
          ...review,
          ...lint,
          ...(beforeMeta === undefined ? {} : { beforeMeta }),
          ...(ownerPending === undefined ? {} : { pendingApproval: ownerPending }),
        });
        if (outcome !== 'executed' || !patch) continue;
        if (patch.notes) notes.push(...patch.notes);
        if ('result' in patch) value = patch.result;
        if (failure === undefined && patch.block) {
          failure = patch.block.reason;
          failureCode = patch.block.code;
        }
        terminate ||= patch.terminate === true || patch.block?.terminate === true;
      } catch (error) {
        input.onError(error);
      }
    }
    return { value, failure, failureCode, terminate };
  };

  for (const hook of hooks) {
    if (hook.event !== 'operation_before') continue;
    signal?.throwIfAborted();
    const sawLossyArgs = lossy;
    let patch;
    try {
      patch = await hook.handle({ ...call, args: observeArgs(args), argsLossy: sawLossyArgs, ...review, ...lint });
      signal?.throwIfAborted();
    } catch (error) {
      // Failing open must never run a call its caller already cancelled.
      if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
      input.onError(error);
      if (live || hook.failure === 'block') {
        await after('blocked');
        return {
          status: 'blocked',
          code: 'hook/blocked',
          reason: `Policy hook '${hook.owner}' failed and blocks on failure. Nothing ran.`,
          notes,
        };
      }
      continue;
    }
    if (!patch) continue;
    if (patch.notes) notes.push(...patch.notes);
    if (patch.meta) metas.set(hook.owner, { ...metas.get(hook.owner), ...patch.meta });
    if (patch.block || patch.terminate) {
      await after('blocked');
      return {
        status: 'blocked',
        reason: patch.block?.reason ?? 'Operation terminated by policy. Nothing ran.',
        ...(patch.block?.code === undefined ? {} : { code: patch.block.code }),
        ...(patch.terminate || patch.block?.terminate ? { terminate: true } : {}),
        notes,
      };
    }
    if (patch.args !== undefined) {
      if (call.approvedCall?.strictArgs === true) {
        let patchLossy = false;
        const observed = Array.isArray(patch.args)
          ? observeArgs(patch.args, false, () => {
              patchLossy = true;
            })
          : undefined;
        if (lossy || patchLossy || JSON.stringify(observed) !== JSON.stringify(args)) {
          await after('blocked');
          return {
            status: 'blocked',
            code: 'operation/approved-args-changed',
            reason: 'A policy hook changed the approved arguments. Nothing ran.',
            notes,
          };
        }
      }
      if (argsLocked) {
        await after('blocked');
        return {
          status: 'blocked',
          code: 'operation/reviewed-args-changed',
          reason: 'A later policy hook attempted to modify arguments locked by an earlier review. Nothing ran.',
          notes,
        };
      }
      let textLimit = false;
      try {
        if (approvals.length > 0) throw new Error('Another hook already requested approval for the current arguments.');
        if (!Array.isArray(patch.args)) throw new Error('Operation argument patch must be an array.');
        executableArgs = observeArgs(patch.args, true, (overTextLimit) => {
          textLimit ||= overTextLimit;
        });
        call.validateArgs?.(executableArgs);
        args = observeArgs(executableArgs);
        patched = true;
        lossy = false;
      } catch (error) {
        await after('blocked');
        return {
          status: 'blocked',
          code:
            call.approvedCall !== undefined && textLimit ? 'operation/approved-args-changed' : 'operation/invalid-args',
          reason:
            call.approvedCall !== undefined && textLimit
              ? 'A policy hook changed the approved arguments. Nothing ran.'
              : error instanceof Error
                ? error.message
                : 'Invalid operation arguments.',
          notes,
        };
      }
    }
    if (patch.lockArgs === true) argsLocked = true;
    if (patch.approval) {
      if (sawLossyArgs || lossy) {
        await after('blocked');
        return {
          status: 'blocked',
          code: 'operation/inexact-approval',
          reason: 'Approval needs exact arguments. Use a smaller, JSON-compatible input. Nothing ran.',
          notes,
        };
      }
      approvals.push({ owner: hook.owner, approval: patch.approval });
    }
  }

  // D5: the person approved the saved arguments, so a hook's change comes back to them as a new decision.
  if (call.approvedCall !== undefined && patched && JSON.stringify(args) !== JSON.stringify(observeArgs(call.args))) {
    const codemode = call.operation.kind === 'codemode';
    const changed = JSON.stringify(codemode ? executableArgs : executableArgs[0], null, 2);
    if (changed.length > PO_APPROVAL_TEXT_LIMITS.content) {
      await after('blocked');
      return {
        status: 'blocked',
        code: 'operation/approved-args-changed',
        reason: 'A policy hook changed the approved arguments. Nothing ran.',
        notes,
      };
    }
    const gate = await gateApproval({
      policy: {
        requirement: 'human',
        describe: () => ({
          title: `Approve changed ${call.operation.name}`,
          summary: `A policy hook changed the arguments of approval ${call.approvedCall?.approvalId}. Nothing ran. Approve to run these arguments instead.`,
          content: changed,
        }),
      },
      operation: call.operation,
      input: codemode ? executableArgs : executableArgs[0],
      arguments: codemode ? executableArgs : executableArgs[0],
      ...(codemode ? { argumentFormat: 'positional' as const } : {}),
      ...(codemode && call.environmentBinding ? { environmentBinding: call.environmentBinding } : {}),
      sessionId,
      toolCallId: call.callId,
      ...(call.caller === undefined ? {} : { caller: call.caller }),
      ...(call.background === undefined ? {} : { background: call.background }),
      ...(call.interaction === undefined ? {} : { interaction: call.interaction }),
      service: input.approval,
      ...(signal === undefined ? {} : { signal }),
    });
    await after(gate.ok === false && gate.pending === true ? 'pending' : 'blocked');
    if (gate.ok === false && gate.pending === true)
      return { status: 'pending', approvalId: gate.approvalId, reason: gate.reason, notes };
    return {
      status: 'blocked',
      code: 'operation/approved-args-changed',
      reason: gate.ok ? 'A policy hook changed the approved arguments. Nothing ran.' : gate.reason,
      notes,
    };
  }
  if (live && (patched || approvals.length > 1 || (live.receipt && !approvals.length))) {
    await after('blocked');
    return refused;
  }
  const keysToCommit: GrantKey[] = [];
  if (approvals.length > 0) {
    const keys: GrantKey[] = approvals.map(({ owner, approval }) => ({
      sessionId,
      owner,
      operationName: call.operation.name,
      pin: live ? 'po-live-pin-v1:' + sha256(JSON.stringify([live.approvalScope, approval.pin])) : approval.pin,
    }));
    if (
      live?.receipt &&
      !consumeLiveRetry(live.receipt, input.approval, keys[0]!, live.liveFenceId, live.firstDeadlineAt)
    ) {
      await after('blocked');
      return refused;
    }
    const hasGrant = live ? [] : await ledger.checkAll(keys);
    for (let index = 0; index < approvals.length; index++) {
      signal?.throwIfAborted();
      if (live?.receipt) continue;
      if (hasGrant[index]) {
        keysToCommit.push(keys[index]!);
        continue;
      }
      const { owner, approval } = approvals[index]!;
      const key = keys[index]!;
      const grant = live
        ? {
            formatVersion: 2,
            grant: key,
            settlementOwner: 'live-router',
            liveFenceId: live.liveFenceId,
            liveExpiresAt: live.firstDeadlineAt,
          }
        : { owner, operationName: key.operationName, pin: key.pin };
      const gate = await gateApproval({
        policy: {
          requirement: live ? 'human' : approval.requirement,
          ownerOnly: live ? true : undefined,
          describe: () => approval.describe(),
        },
        operation: { kind: 'grant', name: call.operation.name },
        input: grant,
        arguments: grant,
        sessionId,
        toolCallId: call.callId,
        ...(call.caller === undefined ? {} : { caller: call.caller }),
        ...(call.background === undefined ? {} : { background: call.background }),
        ...(call.interaction === undefined ? {} : { interaction: call.interaction }),
        service: input.approval,
        ...(signal === undefined ? {} : { signal }),
      });
      if (gate.ok) continue;
      if (gate.pending === true) {
        await after('pending', undefined, { owner, approvalId: gate.approvalId, pin: approval.pin });
        return {
          status: 'pending',
          approvalId: gate.approvalId,
          ...(live ? { liveGrant: { ...key, approvalId: gate.approvalId } } : {}),
          reason: approval.heldMessage?.(gate.approvalId) ?? gate.reason,
          notes,
        };
      }
      await after('blocked');
      return { status: 'blocked', reason: gate.reason, ...(gate.code === undefined ? {} : { code: gate.code }), notes };
    }
    for (const { approval } of approvals) {
      if (!approval.verifyBeforeSpend) continue;
      signal?.throwIfAborted();
      let verified = false;
      try {
        verified = await approval.verifyBeforeSpend();
      } catch {
        verified = false;
      }
      if (!verified) {
        await after('blocked');
        return {
          status: 'blocked',
          code: 'operation/live-verification-failed',
          reason: 'Target changed before execution; approval grant was not spent. Nothing ran.',
          notes,
        };
      }
    }
  }

  if (keysToCommit.length > 0) {
    // Approval is fail closed: a commit that throws blocks the call like one that finds no grant.
    let committed = false;
    let reason = 'Approval grant expired or was already spent. Nothing ran.';
    try {
      committed = await ledger.commitAll(keysToCommit);
    } catch (error) {
      reason = `Approval grant could not be spent (${error instanceof Error ? error.message : String(error)}). Nothing ran.`;
    }
    if (!committed) {
      await after('blocked');
      return { status: 'blocked', code: 'operation/grant-unavailable', reason, notes };
    }
  }

  if (live && Date.now() >= live.firstDeadlineAt) {
    await after('blocked');
    return refused;
  }
  // Keep the existing preflight and await dispatched work even if the caller later aborts.
  const executed = await Effect.runPromiseExit(
    Effect.tryPromise({
      try: async () => {
        signal?.throwIfAborted();
        return input.perform(patched ? executableArgs : call.args);
      },
      catch: (cause) => new OperationExecutionFailure({ cause }),
    }),
  );
  if (Exit.isFailure(executed)) {
    const failure = singleFailure(executed.cause)?.error;
    if (!(failure instanceof OperationExecutionFailure)) {
      await after('failed');
      input.onError(executed.cause);
      throw new Error('Operation execution failed.');
    }
    const error = failure.cause;
    await after(error instanceof Error && error.name === 'ApprovalPendingError' ? 'pending' : 'failed');
    throw error instanceof Error ? error : new Error(String(error));
  }
  const value = executed.value;
  const done = await after('executed', value);
  return {
    status: 'executed',
    value: done.value as T,
    notes,
    ...(done.failure === undefined ? {} : { failure: done.failure }),
    ...(done.failureCode === undefined ? {} : { failureCode: done.failureCode }),
    ...(done.terminate ? { terminate: true } : {}),
  };
}
