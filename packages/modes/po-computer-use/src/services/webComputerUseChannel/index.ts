import {
  PoComputerUseHostError,
  type PoHubChannelSource,
  type PoHubChannelConnection,
  type PoHubSessionScope,
  type PoHubChannel,
} from '@agimon-ai/po-core/hubChannel';
import { Effect, Result } from 'effect';
import { Value } from 'typebox/value';

import { ComputerRefusal } from '../../dataTypes/computerBoundaryFailure';
import { MissingComputerUseApiError } from '../../dataTypes/missingComputerUseApiError';
import { computerBoundaryCause } from '../../models/computerBoundaryFailure';
import { LiveActivationSchema, LiveProposalSchema, ResumeSchema, SpeedSchema } from '../../schemas/apiContracts';
import { computerUseSessionApiError } from '../../services/webComputerUseAvailability';
import {
  API_BASE_PATH,
  computerUseChannelType,
  COMPUTER_USE_ROUTES,
  LEASE_HOLDING_PHASES,
  type ComputerUseControlRequest,
  type ComputerUseBrokerRequest,
  type ComputerUseBrowserCommand,
  type ComputerUseChannelPayload,
  type ComputerUseSessionView,
} from '../../types/computerUseApi';
import { computerIo, runComputer, type ComputerInvocation } from '../computerEffects';
import { liveShareable, liveStartFailure } from '../liveTargets';
export { computerUseChannelType };

/** Computer use runs on the Po Desktop host, so every other client declines it. */
const DESKTOP_UNAVAILABLE = 'Po Desktop computer use is unavailable.';
const SESSION_READY_ATTEMPTS = 5;
const SESSION_READY_RETRY_MS = 200;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function command(value: unknown): ComputerUseBrowserCommand | undefined {
  const input = record(value);
  if (!input) return;
  if (
    input.action === 'live_details' &&
    typeof input.approvalId === 'string' &&
    input.approvalId.length > 0 &&
    input.approvalId.length <= 256 &&
    Object.keys(input).length === 2
  )
    return { action: 'live_details', approvalId: input.approvalId };
  if (Value.Check(ResumeSchema, input) || Value.Check(SpeedSchema, input)) return input;
  if (
    input.action === 'request_live_activation' &&
    Object.keys(input).length === 2 &&
    Value.Check(LiveProposalSchema, input.proposal)
  )
    return { action: input.action, proposal: input.proposal };
  if (Object.keys(input).length !== 1) return;
  return input.action === 'status' || input.action === 'stop' || input.action === 'targets'
    ? { action: input.action }
    : undefined;
}

function sessionState(value: unknown): ComputerUseSessionView | undefined {
  const input = record(value);
  if (
    typeof input?.sessionId !== 'string' ||
    typeof input.revision !== 'number' ||
    typeof input.wake !== 'number' ||
    !['inactive', ...LEASE_HOLDING_PHASES, 'stopping', 'failed'].includes(input.phase as string)
  )
    return undefined;
  // Never cache private activation identity, even for an owner.
  const { liveActivationIdentity: _identity, vision: _vision, ...state } = input;
  return state as unknown as ComputerUseSessionView;
}

function interactiveOwner(connection?: PoHubChannelConnection) {
  return (
    connection?.hostOwnerVerified === true &&
    (connection.interactiveChannel === 'web' || connection.interactiveChannel === 'phone')
  );
}

function privateOwner(connection: PoHubChannelConnection, sessionId: string) {
  return (
    !!connection.connectionId &&
    interactiveOwner(connection) &&
    (connection.interactiveChannel === 'phone' || connection.desktopAuthorized === true) &&
    connection.canInteract?.(sessionId) !== false
  );
}
function publicPayload({
  liveDetails: _details,
  vision: _vision,
  owner: _owner,
  liveEnabled: _enabled,
  liveControl: _control,
  ...payload
}: ComputerUseChannelPayload): ComputerUseChannelPayload {
  const target = payload.state.target;
  if (payload.state.live && target) {
    const { target: _target, ...state } = payload.state;
    return { ...payload, state };
  }
  if (!target) return payload;
  const { windowTitle: _title, displayName: _name, ...publicTarget } = target;
  return { ...payload, state: { ...payload.state, target: publicTarget } };
}

export function createComputerUseChannel(invocation?: ComputerInvocation): PoHubChannel {
  let receiveCommand:
    | ((scope: PoHubSessionScope, payload: unknown, connection: PoHubChannelConnection) => void)
    | undefined;
  return {
    frameType: computerUseChannelType,
    lifecycle: 'hub',
    perConnection: true,
    start(host) {
      const scopes = new Map<string, PoHubSessionScope>();
      const latest = new Map<string, ComputerUseChannelPayload>();
      const liveAttempts = new Map<string, { id: string; stop?: Promise<boolean>; confirmed?: boolean }>();
      let revocationGeneration = 0;
      const grants = new Map<string, string>();
      // A delayed broker commit must not cause a second Desktop stop for a retired grant.
      const retired = new Map<string, string>();
      const subscriptions = new Map<string, () => void>();
      const processing = new Set<string>();
      const rerun = new Map<string, ComputerUseSessionView | undefined>();
      const requests = new Map<string, AbortController>();
      // Track admission per session. Only Desktop can arbitrate actual process and window ownership.
      const holders = new Map<string, 'exclusive' | 'background'>();
      const blocked = (id: string, background = false) => {
        for (const [owner, mode] of holders) if (owner !== id && (!background || mode !== 'background')) return true;
        return false;
      };
      let closed = false;

      const lifetimes = new Map<string, AbortController>();
      const sessionRequest = Effect.fnUntraced(function* (scope: PoHubSessionScope, path: string, value?: unknown) {
        for (let attempt = 1; ; attempt++) {
          if (closed || scopes.get(scope.sessionId) !== scope)
            return yield* Effect.fail(new ComputerRefusal({ message: 'Computer-use session is closed.' }));
          const response = yield* computerIo(() =>
            host.requestSessionApi(scope, {
              basePath: API_BASE_PATH,
              path,
              method: value === undefined ? 'GET' : 'POST',
              ...(value === undefined ? {} : { body: JSON.stringify(value) }),
            }),
          );
          const body: unknown = yield* computerIo(() => response.json());
          if (response.ok) return body;
          // Only this exact guard proves nothing was dispatched, including POST requests.
          if (
            response.status !== 503 ||
            attempt >= SESSION_READY_ATTEMPTS ||
            record(body)?.error !== 'Session selection is not ready.'
          )
            return yield* Effect.fail(computerUseSessionApiError(response.status, body));
          yield* Effect.sleep(SESSION_READY_RETRY_MS);
        }
      });
      const launch = (scope: PoHubSessionScope, program: Effect.Effect<void, Error>, kind = 'state handling') => {
        const lifetime = lifetimes.get(scope.sessionId);
        if (!lifetime || closed || scopes.get(scope.sessionId) !== scope) return;
        void runComputer(invocation, program, lifetime.signal).catch((error: unknown) => {
          if (lifetime.signal.aborted) return;
          if (error instanceof MissingComputerUseApiError) latest.delete(scope.sessionId);
          else
            host.onNotice(
              'computer-use ' +
                kind +
                ' failed for ' +
                scope.sessionId +
                ' (' +
                (error instanceof Error ? error.message : String(error)) +
                ')',
            );
        });
      };
      const publish = (
        scope: PoHubSessionScope,
        state: ComputerUseSessionView,
        vision?: ComputerUseChannelPayload['vision'],
      ): void => {
        if (!['inactive', 'failed', 'awaiting_confirmation'].includes(state.phase)) {
          holders.set(scope.sessionId, state.execution ?? 'exclusive');
        } else if (holders.delete(scope.sessionId)) {
          grants.delete(scope.sessionId);
          liveAttempts.delete(scope.sessionId);
        }
        const policy = host.computerUse?.policy;
        const enabled =
          host.computerUse?.available && policy?.enabled && policy.liveDesktop.enabled && policy.liveDesktop.vision;
        const payload: ComputerUseChannelPayload = {
          ...(enabled
            ? {
                liveEnabled: true,
                ...(policy.liveDesktop.control ? { liveControl: true } : {}),
                ...(vision ? { vision } : {}),
              }
            : {}),
          state,
          targets: [],
          ...(blocked(scope.sessionId) ? { busy: true } : {}),
        };
        latest.set(scope.sessionId, payload);
        host.publish(scope.sessionId, publicPayload(payload));
      };

      const refresh = Effect.fnUntraced(function* (scope: PoHubSessionScope) {
        const raw = yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubState);
        const state = sessionState(raw);
        const { provider, model, billingSource } = record(record(raw)?.vision) ?? {};
        if (!state || state.sessionId !== scope.sessionId)
          return yield* Effect.fail(
            new ComputerRefusal({ message: 'Computer-use API returned an invalid session state.' }),
          );
        // Ignore a status response overtaken by a newer channel event (in particular Stop).
        const current = latest.get(scope.sessionId)?.state;
        if (current && current.revision > state.revision) return current;
        publish(
          scope,
          state,
          typeof provider === 'string' && typeof model === 'string' && typeof billingSource === 'string'
            ? { provider, model, billingSource }
            : undefined,
        );
        return state;
      });
      const startRequest = Effect.fnUntraced(function* (id: string) {
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            const controller = new AbortController();
            requests.set(id, controller);
            return controller;
          }),
          (controller) =>
            Effect.sync(() => {
              if (requests.get(id) === controller) requests.delete(id);
              controller.abort();
            }),
        );
      });
      const completePending = Effect.fnUntraced(function* (
        scope: PoHubSessionScope,
        pending: ComputerUseBrokerRequest,
      ) {
        const desktop = host.computerUse;
        if (!desktop?.available) return yield* Effect.fail(new ComputerRefusal({ message: DESKTOP_UNAVAILABLE }));
        const controller = yield* startRequest(scope.sessionId);
        const result = yield* Effect.result(
          computerIo(() =>
            desktop.request(scope, {
              operation: pending.operation,
              signal: controller.signal,
              payload:
                pending.operation === 'act'
                  ? {
                      grantId: pending.grantId,
                      sequence: pending.sequence,
                      action: pending.payload,
                      ...(pending.executionFence
                        ? { executionFence: pending.executionFence, epoch: pending.executionFence.epoch }
                        : {}),
                    }
                  : pending.operation === 'annotate'
                    ? { ...record(pending.payload), grantId: pending.grantId }
                    : {
                        ...record(pending.payload),
                        grantId: pending.grantId,
                        includeScreenshot: record(pending.payload)?.includeScreenshot !== false,
                      },
            }),
          ),
        );
        // A failed receipt is uncertain. Never submit another receipt or re-dispatch the action.
        const failure = Result.isFailure(result) ? computerBoundaryCause(result.failure) : undefined;
        // An app timeout consumed its sequence. Only a fresh, independent ownership
        // check may keep this grant alive. Do not resubmit the action on either path.
        if (failure instanceof PoComputerUseHostError && failure.code === 'app_reply_timeout') {
          const status = yield* computerIo(() =>
            desktop.request(scope, {
              operation: 'lease_status',
              payload: { grantId: pending.grantId },
              signal: controller.signal,
            }),
          ).pipe(
            Effect.map(record),
            Effect.catch(() => Effect.succeed(undefined)),
          );
          if (
            !pending.executionFence ||
            !pending.sequence ||
            controller.signal.aborted ||
            grants.get(scope.sessionId) !== pending.grantId ||
            status?.ownedBySession !== true ||
            status.grantId !== pending.grantId ||
            status.epoch !== pending.executionFence.epoch ||
            status.paused !== false ||
            status.nextSequence !== pending.sequence + 1 ||
            !Number.isSafeInteger(status.expiresAt) ||
            Number(status.expiresAt) <= Date.now()
          ) {
            yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubComplete, {
              id: pending.id,
              error: 'Live action unconfirmed.',
              code: 'outcome_uncertain',
            });
            return;
          }
        }
        const receipt = Result.isFailure(result)
          ? {
              error: liveAttempts.has(scope.sessionId) ? 'Desktop request failed.' : result.failure.message,
              ...(failure instanceof PoComputerUseHostError ? { code: failure.code, details: failure.details } : {}),
            }
          : { result: result.success };
        yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubComplete, { id: pending.id, ...receipt });
      }, Effect.scoped);
      const authorization = Effect.fnUntraced(function* (scope: PoHubSessionScope) {
        return (yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubAuthorization)) as { grantId: string } | null;
      });
      // Do not enqueue behind activation, a pending action, or even a broker read.
      // Legacy grants still need the regular stop receipt for their recording.
      const stopSessionControl = (scope: PoHubSessionScope) => {
        const { sessionId } = scope;
        const attempt = liveAttempts.get(sessionId);
        if (!attempt) return;
        if (attempt.stop) return attempt.stop;
        if (attempt.confirmed !== undefined) return Promise.resolve(attempt.confirmed);
        const grantId = grants.get(sessionId);
        const desktop = host.computerUse;
        const revoke = async () => {
          if (!desktop?.available) return false;
          if (desktop.stopGrant) {
            const target = { sessionId, activationAttemptId: attempt.id, grantId };
            return (await desktop.stopGrant(target)) && (await desktop.verifyRevoked?.(target)) === true;
          }
          const receipt = record(
            await desktop.request(scope, {
              operation: 'emergency_stop',
              payload: {
                sessionId,
                activationAttemptId: attempt.id,
                ...(grantId ? { grantId } : {}),
                revocationGeneration: ++revocationGeneration,
              },
            }),
          );
          return receipt?.status === 'confirmed_revoked' || (!grantId && receipt?.status === 'no_grant_created');
        };
        attempt.stop = revoke()
          .then(async (confirmed) => {
            // A hung data dispatch or activation must not block the stop receipt.
            if (confirmed && !closed && scopes.get(sessionId) === scope && liveAttempts.get(sessionId) === attempt) {
              await runComputer(
                invocation,
                sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, { revokedAttempt: attempt.id }),
              );
            }
            return confirmed;
          })
          .catch(() => false)
          .then((confirmed) => {
            attempt.stop = undefined;
            attempt.confirmed = confirmed;
            if (!confirmed) host.onNotice('computer-use emergency stop unconfirmed; session quarantined');
            return confirmed;
          });
        requests.get(sessionId)?.abort();
        return attempt.stop;
      };
      const stopSession = Effect.fnUntraced(function* (scope: PoHubSessionScope) {
        const id = scope.sessionId;
        requests.get(id)?.abort();
        const emergency = stopSessionControl(scope);
        if (emergency) {
          if (!(yield* computerIo(() => emergency)))
            return yield* Effect.fail(new ComputerRefusal({ message: 'Desktop revocation unconfirmed.' }));
          return;
        }
        const current = yield* authorization(scope);
        const grantId = current?.grantId ?? grants.get(id);
        let artifact: unknown;
        const desktop = host.computerUse;
        if (grantId !== undefined && retired.get(id) !== grantId && desktop?.available) {
          grants.delete(id);
          const stopped = yield* Effect.result(
            computerIo(() => desktop.request(scope, { operation: 'stop', payload: { grantId } })),
          );
          if (Result.isSuccess(stopped)) {
            const receipt = record(stopped.success);
            if (receipt?.stopped === true) artifact = receipt.artifact;
          } else {
            const message = stopped.failure.message;
            artifact = {
              artifactId: crypto.randomUUID(),
              status: 'failed',
              failure: { code: 'recording_failed', message: message.slice(0, 512) },
            };
            host.onNotice('computer-use Desktop stop was already unavailable (' + message + ')');
          }
        }
        yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, { stoppedGrantId: grantId, artifact });
        grants.delete(id);
        holders.delete(id);
      });
      const activate = Effect.fnUntraced(function* (scope: PoHubSessionScope, activation: unknown) {
        const desktop = host.computerUse;
        const id = scope.sessionId;
        // Check ownership after awaiting admission, never before it.
        const background =
          record(activation)?.execution === 'background' && record(activation)?.grantMode === undefined;
        const busy = blocked(id, background);
        if (busy || !desktop?.available) {
          yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, {
            error: busy ? 'Computer use is active in another session.' : DESKTOP_UNAVAILABLE,
          });
          return false;
        }
        if (record(activation)?.grantMode !== undefined) {
          // Only a local handshake refusal is known not to have reached Desktop. Once dispatched,
          // even an identical error message must go through attempt-scoped revocation.
          if ('supportsLiveDesktop' in desktop && desktop.supportsLiveDesktop === false) {
            yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, {
              error: 'Update Po Desktop to use Live Desktop (IPC v2, Live Desktop protocol 11).',
            });
            return false;
          }
          const policy = desktop.policy;
          const now = Date.now();
          if (
            !policy?.enabled ||
            !policy.liveDesktop.enabled ||
            !Value.Check(LiveActivationSchema, activation) ||
            ('scope' in activation.target && activation.capabilities.control) ||
            activation.expiresAt <= now ||
            activation.createdAt > now + 5000 ||
            activation.expiresAt <= activation.createdAt ||
            activation.expiresAt - activation.createdAt > 120000 ||
            (!activation.capabilities.vision && activation.retention === 'record') ||
            (activation.capabilities.vision && !policy.liveDesktop.vision) ||
            (activation.capabilities.control && !policy.liveDesktop.control) ||
            (activation.capabilities.hybridInput && !policy.liveDesktop.hybridInput)
          ) {
            yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, { error: DESKTOP_UNAVAILABLE });
            return false;
          }
          liveAttempts.set(id, { id: activation.activationAttemptId });
        }
        holders.set(id, background ? 'background' : 'exclusive');
        const controller = yield* startRequest(id);
        const result = yield* Effect.result(
          computerIo(() =>
            desktop
              .request(scope, { operation: 'activate', payload: activation, signal: controller.signal })
              .then((value) => {
                // Non-cooperative Desktop can resolve after a removed session or a retired generation.
                const grantId = record(value)?.grantId;
                if (typeof grantId === 'string') {
                  if (controller.signal.aborted || closed || scopes.get(id) !== scope) {
                    void desktop
                      .request(scope, { operation: 'stop', payload: { grantId } })
                      .catch((error) =>
                        host.onNotice('computer-use late grant cleanup failed (' + String(error) + ')'),
                      );
                  } else grants.set(id, grantId);
                }
                return value;
              }),
          ),
        );
        if (controller.signal.aborted && liveAttempts.has(id)) return false;
        if (Result.isFailure(result)) {
          // The Desktop might have issued a grant before the activation response
          // was lost. Only an attempt-scoped revocation can release that lease.
          if (liveAttempts.has(id)) {
            // Without the reason, a refusal by the Mac looks like the person cancelled.
            const reason = liveStartFailure(result.failure.message);
            host.onNotice('computer-use Live activation failed (' + reason + ')');
            yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubRequestStop, { reason });
            yield* stopSession(scope);
            return false;
          }
          holders.delete(id);
          yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, { error: result.failure.message });
          return false;
        }
        if (controller.signal.aborted) return false;
        const receipt = yield* Effect.result(
          sessionRequest(scope, COMPUTER_USE_ROUTES.hubStop, { host: result.success }),
        );
        if (Result.isFailure(receipt)) {
          // The POST may have committed. Reconcile by reading, never by resending the grant.
          const grantId = record(result.success)?.grantId;
          if (typeof grantId === 'string') {
            const current = yield* authorization(scope).pipe(Effect.orElseSucceed(() => null));
            if (current?.grantId !== grantId && grants.get(id) === grantId) {
              if (liveAttempts.has(id)) {
                yield* stopSession(scope);
                return false;
              }
              grants.delete(id);
              retired.set(id, grantId);
              const cleanup = yield* Effect.result(
                computerIo(() => desktop.request(scope, { operation: 'stop', payload: { grantId } })),
              );
              if (Result.isFailure(cleanup))
                host.onNotice('computer-use grant cleanup failed (' + cleanup.failure.message + ')');
            }
          }
          return yield* Effect.fail(receipt.failure);
        }
        return true;
      }, Effect.scoped);
      const dispatch = Effect.fnUntraced(function* (scope: PoHubSessionScope, announced?: ComputerUseSessionView) {
        const id = scope.sessionId;
        const state = announced ?? (yield* refresh(scope));
        // Reconstitute the priority stop key on channel restart. Only the hub
        // sees the grant id; the request id is an activation attempt, not authority.
        if (
          (state.epoch !== undefined || (state.live && state.phase !== 'awaiting_confirmation')) &&
          state.requestId &&
          !liveAttempts.has(id)
        )
          liveAttempts.set(id, { id: state.requestId });
        if (['active', 'paused_approval', 'sealed', 'paused_takeover', 'resyncing'].includes(state.phase)) {
          const recovering = !grants.has(id);
          if (recovering) {
            const current = yield* authorization(scope);
            if (current && retired.get(id) !== current.grantId) grants.set(id, current.grantId);
          }
          const expired = typeof state.expiresAt === 'number' && state.expiresAt <= Date.now();
          const desktop = host.computerUse;
          const grantId = grants.get(id);
          const owned =
            !expired &&
            desktop?.available &&
            ((!recovering && !!desktop.policy) ||
              (yield* computerIo(() =>
                desktop.request(
                  scope,
                  desktop.policy && grantId
                    ? { operation: 'lease_status', payload: { grantId } }
                    : { operation: 'status' },
                ),
              ).pipe(
                Effect.map(
                  (value) =>
                    record(value)?.ownedBySession === true &&
                    (!desktop.policy || (grantId !== undefined && record(value)?.grantId === grantId)),
                ),
                Effect.catch(() => Effect.succeed(false)),
              )));
          if (!owned) {
            yield* stopSession(scope);
            yield* refresh(scope);
            return;
          }
        }
        if (state.phase === 'awaiting_confirmation') {
          const activation = yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubActivation);
          if (activation !== null) {
            const granted = yield* activate(scope, activation);
            yield* refresh(scope);
            if (!granted) return;
          }
        }
        if (state.phase === 'stopping') {
          yield* stopSession(scope);
          yield* refresh(scope);
          return;
        }
        const pending = (yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubNext)) as ComputerUseBrokerRequest | null;
        if (pending !== null) yield* completePending(scope, pending);
      });
      const processScope = (scope: PoHubSessionScope, announced?: ComputerUseSessionView): void => {
        const id = scope.sessionId;
        if (closed || scopes.get(id) !== scope) return;
        if (processing.has(id)) {
          rerun.set(id, announced);
          return;
        }
        processing.add(id);
        const lifetime = lifetimes.get(id);
        launch(
          scope,
          dispatch(scope, announced).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (closed || lifetimes.get(id) !== lifetime) return;
                processing.delete(id);
                if (rerun.has(id)) {
                  const next = rerun.get(id);
                  rerun.delete(id);
                  processScope(scope, next);
                }
              }),
            ),
          ),
        );
      };
      // Never wait behind the data pump. Claim once, even if several wakes race.
      const processControl = Effect.fnUntraced(function* (scope: PoHubSessionScope) {
        const pending = (yield* sessionRequest(
          scope,
          COMPUTER_USE_ROUTES.hubControlNext,
        )) as ComputerUseControlRequest | null;
        if (!pending) return;
        const desktop = host.computerUse;
        const result = yield* Effect.result(
          computerIo((signal) => {
            if (!desktop?.available || grants.get(scope.sessionId) !== pending.grantId)
              throw new ComputerRefusal({ message: DESKTOP_UNAVAILABLE });
            return desktop.request(scope, {
              operation: pending.operation,
              payload: { ...pending.payload, grantId: pending.grantId },
              signal,
            });
          }),
        );
        yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubControlComplete, {
          id: pending.id,
          ...(Result.isFailure(result) ? { error: 'Desktop control failed.' } : { result: result.success }),
        });
      });
      const onState = (scope: PoHubSessionScope, payload: unknown): void => {
        const state = sessionState(payload);
        if (state === undefined || state.sessionId !== scope.sessionId) return;
        if (state.phase === 'stopping') {
          const attempt = liveAttempts.get(scope.sessionId);
          if (attempt?.confirmed === false && state.revision > (latest.get(scope.sessionId)?.state.revision ?? -1)) {
            attempt.confirmed = undefined;
          }
          void stopSessionControl(scope);
        }
        if (state.controlPending) launch(scope, processControl(scope), 'priority control');
        // Legacy activation must still receive its grant ID so Desktop can stop it.
        if (
          (state.phase === 'stopping' && grants.has(scope.sessionId)) ||
          state.phase === 'failed' ||
          state.phase === 'inactive'
        )
          requests.get(scope.sessionId)?.abort();
        publish(scope, state);
        processScope(scope, state);
      };

      receiveCommand = (address, payload, connection) => {
        const parsed = command(payload);
        const scope = scopes.get(address.sessionId);
        if (!parsed || !scope) return;
        launch(
          scope,
          Effect.gen(function* () {
            if (parsed.action === 'live_details') {
              if (!privateOwner(connection, scope.sessionId) || !host.publishToConnection) return;
              const approvalId = parsed.approvalId;
              const details = yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubLiveDetails, {
                approvalId,
                connectionId: connection.connectionId,
                channel: connection.interactiveChannel,
              });
              const snapshot = latest.get(scope.sessionId);
              if (snapshot && scopes.get(scope.sessionId) === scope && privateOwner(connection, scope.sessionId))
                host.publishToConnection(connection.connectionId, scope.sessionId, {
                  ...snapshot,
                  owner: true,
                  liveDetails: { approvalId, details },
                });
              return;
            }
            if (
              parsed.action === 'resume' ||
              parsed.action === 'set_cursor_speed' ||
              parsed.action === 'targets' ||
              parsed.action === 'request_live_activation'
            ) {
              if (!privateOwner(connection, scope.sessionId)) return;
              if (parsed.action === 'set_cursor_speed') {
                yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubSpeed, parsed);
                return;
              }
              if (parsed.action === 'resume') {
                yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubResume, parsed);
                return;
              }
              if (parsed.action === 'request_live_activation') {
                yield* sessionRequest(scope, COMPUTER_USE_ROUTES.hubRequestLiveActivation, parsed.proposal);
                return;
              }
              const desktop = host.computerUse;
              if (!desktop?.available || desktop.enabled === false || !host.publishToConnection) return;
              const targets = yield* computerIo((signal) => desktop.request(scope, { operation: 'targets', signal }));
              const snapshot = latest.get(scope.sessionId);
              if (
                snapshot &&
                scopes.get(scope.sessionId) === scope &&
                privateOwner(connection, scope.sessionId) &&
                Array.isArray(targets)
              ) {
                host.publishToConnection(connection.connectionId, scope.sessionId, {
                  ...snapshot,
                  owner: true,
                  targets: targets.filter(
                    (target) => record(target) && target.scope !== 'desktop' && liveShareable(target),
                  ),
                });
              }
              return;
            }
            if (parsed.action === 'stop') {
              // Only a new, explicit Stop may retry an unconfirmed revocation.
              const attempt = liveAttempts.get(scope.sessionId);
              if (attempt?.confirmed === false) attempt.confirmed = undefined;
              void stopSessionControl(scope);
              const stopped = (yield* sessionRequest(
                scope,
                COMPUTER_USE_ROUTES.hubRequestStop,
                {},
              )) as ComputerUseSessionView;
              processScope(scope, stopped);
              return;
            }
            yield* refresh(scope);
            processScope(scope);
          }),
          'command',
        );
      };
      const source: PoHubChannelSource = {
        payloadFor: (scope, connection) => {
          const payload = latest.get(scope.sessionId);
          return !payload
            ? undefined
            : connection && privateOwner(connection, scope.sessionId)
              ? { ...payload, owner: true }
              : publicPayload(payload);
        },
        sessionAdded(scope) {
          if (closed) return;
          if (scopes.has(scope.sessionId)) source.sessionRemoved?.(scope.sessionId);
          lifetimes.set(scope.sessionId, new AbortController());
          scopes.set(scope.sessionId, scope);
          const desktop = host.computerUse;
          const pending = desktop?.pendingRevocation?.(scope.sessionId);
          if (pending && desktop?.stopGrant) {
            const target = { sessionId: scope.sessionId, ...pending };
            const uncertain = () => host.onNotice('computer-use emergency stop unconfirmed; session quarantined');
            const retry = async () => {
              if (
                !desktop.available ||
                !(await desktop.stopGrant?.(target)) ||
                !(await desktop.verifyRevoked?.(target))
              )
                uncertain();
            };
            void retry().catch(uncertain);
          }
          const unsubscribe = host.directEvents.subscribe(
            computerUseChannelType,
            scope.sessionId,
            (payload) => onState(scope, payload),
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
          processScope(scope);
        },
        sessionRemoved(sessionId) {
          const lifetime = lifetimes.get(sessionId);
          lifetimes.delete(sessionId);
          lifetime?.abort();
          requests.get(sessionId)?.abort();
          requests.delete(sessionId);
          rerun.delete(sessionId);
          const scope = scopes.get(sessionId);
          const grantId = grants.get(sessionId);
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          if (
            scope !== undefined &&
            !stopSessionControl(scope) &&
            grantId !== undefined &&
            host.computerUse?.available
          ) {
            void host.computerUse
              .request(scope, { operation: 'stop', payload: { grantId } })
              .catch((error: unknown) =>
                host.onNotice(
                  `computer-use session cleanup failed (${error instanceof Error ? error.message : String(error)})`,
                ),
              );
          }
          liveAttempts.delete(sessionId);
          retired.delete(sessionId);
          scopes.delete(sessionId);
          latest.delete(sessionId);
          grants.delete(sessionId);
          processing.delete(sessionId);
          holders.delete(sessionId);
        },
        close() {
          closed = true;
          for (const lifetime of lifetimes.values()) lifetime.abort();
          lifetimes.clear();
          processing.clear();
          for (const controller of requests.values()) controller.abort();
          requests.clear();
          rerun.clear();
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          for (const scope of scopes.values()) void stopSessionControl(scope);
          if (host.computerUse?.available) {
            for (const [sessionId, grantId] of grants) {
              const scope = scopes.get(sessionId);
              if (scope !== undefined && !liveAttempts.has(sessionId))
                void host.computerUse
                  .request(scope, { operation: 'stop', payload: { grantId } })
                  .catch((error: unknown) =>
                    host.onNotice(`computer-use Desktop stop failed during shutdown (${String(error)})`),
                  );
            }
          }
          scopes.clear();
          latest.clear();
          retired.clear();
          grants.clear();
          holders.clear();
          liveAttempts.clear();
        },
      };
      return source;
    },
    receive(scope, payload, connection) {
      if (
        connection.desktopAuthorized !== true &&
        connection.computerUseAuthorized !== true &&
        connection.hostOwnerVerified !== true
      )
        return;
      receiveCommand?.(scope, payload, connection);
    },
  };
}
