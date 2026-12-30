import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { ExecutionPlacementSchema } from '@agimon-ai/po-core/sharedModels';
import { assertCoordinatorBrief } from '@agimon-ai/po-session';
import { Check } from 'typebox/value';

import {
  DECISION_BOUNDARY_MAX,
  SetDecisionBoundaryParamsSchema,
  StartSessionParamsSchema,
} from '../../schemas/startSession';
import { peerSessionReference } from '../peerTransport';
import type {
  CoordinatorSessionsOptions,
  SetDecisionBoundaryInput,
  SetDecisionBoundaryResult,
  StartSessionInput,
  StartSessionResult,
} from './type';

export type {
  CoordinatorSessionsOptions,
  SetDecisionBoundaryInput,
  SetDecisionBoundaryResult,
  StartSessionInput,
  StartSessionResult,
} from './type';
// web-plugin-tool-renderers: ignore start_session (Optional Team owns the card; other hosts use the generic card.)
export const START_SESSION_TOOL_NAME = 'start_session';
// web-plugin-tool-renderers: ignore set_decision_boundary (Uses the generic card; hidden while code mode is active.)
export const SET_DECISION_BOUNDARY_TOOL_NAME = 'set_decision_boundary';

function field(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be non-empty text.`);
  return value.trim();
}

/** Validate at every public entry, including compatibility forwarders. */
export function parseStartSessionInput(raw: unknown): StartSessionInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('startSession input must be an object.');
  const params = raw as Record<string, unknown>;
  const extra = Object.keys(params).filter((key) => !Object.hasOwn(StartSessionParamsSchema.properties, key));
  if (extra.length) throw new Error(`Unknown field: ${extra.join(', ')}.`);
  const { placement, attemptId } = params;
  if (placement !== undefined && !Check(ExecutionPlacementSchema, placement))
    throw new Error('Invalid session placement.');
  const local = {
    name: field(params, 'name'),
    brief: field(params, 'brief'),
    ...(params.workspaceId === undefined ? {} : { workspaceId: field(params, 'workspaceId') }),
  };
  if (!placement || placement.mode === 'local') {
    if (attemptId !== undefined) throw new Error('attemptId requires remote placement.');
    return local;
  }
  if (typeof attemptId !== 'string' || !Check(StartSessionParamsSchema.properties.attemptId, attemptId))
    throw new Error('Remote placement needs a valid attemptId.');
  return { ...local, placement: structuredClone(placement), attemptId };
}

export async function startCoordinatedSession(
  options: CoordinatorSessionsOptions,
  raw: unknown,
  signal?: AbortSignal,
): Promise<StartSessionResult> {
  signal?.throwIfAborted();
  if (options.provenance() !== COORDINATOR_SESSION_PROVENANCE)
    throw new Error('Only a coordinator session can start sessions.');
  const coordination = options.coordination();
  if (!coordination) throw new Error('This host cannot start sessions.');
  const request = parseStartSessionInput(raw);
  const { placement, attemptId, ...local } = request;
  if (placement && placement.mode !== 'local') {
    if (!attemptId) throw new Error('Remote placement needs a valid attemptId.');
    assertCoordinatorBrief(local.brief);
    const remote = options.remoteExecution?.();
    if (!remote || !coordination.reserveRemoteStart) throw new Error('Remote session placement is unavailable.');
    const workspaceId = await coordination.reserveRemoteStart({ ...local, attemptId });
    signal?.throwIfAborted();
    if (options.provenance() !== COORDINATOR_SESSION_PROVENANCE)
      throw new Error('Only a coordinator session can start sessions.');
    let receipt;
    try {
      receipt = await remote.admit({ kind: 'session', ...local, workspaceId, placement, attemptId });
    } catch {
      // The request may have committed. Never include transport diagnostics in tool output.
    }
    if (!receipt || receipt.attemptId !== attemptId || receipt.state === 'pending')
      throw new Error('Remote start unconfirmed. Retry only with identical input and the same attemptId.');
    if (receipt.state === 'rejected') throw new Error('Remote start rejected: ' + receipt.reason);
    const { kind, target } = receipt.ref;
    if (
      kind !== 'session' ||
      target.workspaceId !== workspaceId ||
      (placement.mode === 'host' &&
        (target.hostId !== placement.target.hostId || target.networkId !== placement.target.networkId))
    )
      throw new Error('Unexpected remote session receipt. Do not start again.');
    const sessionId = peerSessionReference(target.hostId, target.sessionId);
    await options.started?.(sessionId);
    return { sessionId };
  }
  // Creation may have committed before cancellation or a first-prompt failure. Never hide its id.
  const result: StartSessionResult = await coordination.startSession(local);
  await options.started?.(String(result.sessionId));
  return {
    sessionId: String(result.sessionId),
    ...(result.promptError === undefined ? {} : { promptError: String(result.promptError) }),
    ...(result.goal === undefined ? {} : { goal: result.goal === true }),
  };
}

export function createStartSessionTool(
  options: CoordinatorSessionsOptions,
): PoHeadlessTool<typeof StartSessionParamsSchema> {
  return {
    name: START_SESSION_TOOL_NAME,
    effect: 'write',
    label: 'Start session',
    mainAgentOnly: true,
    description:
      'Coordinators only: start briefed independent work in your scope. Home may target an uncoordinated workspace. Limited to 5 an hour.',
    parameters: StartSessionParamsSchema,
    promptGuidelines: [
      'Use sessions.start only for independent work the person will follow on its own. Use a subagent for work you will wait on, and network.send for an existing session.',
    ],
    executionMode: 'serial',
    async execute(_id, parameters, signal) {
      const result = await startCoordinatedSession(options, parameters, signal);
      return {
        content: [
          {
            type: 'text',
            text: result.promptError
              ? `Created session ${result.sessionId}, but its first prompt failed: ${result.promptError}. Do not start it again.`
              : `Started session ${result.sessionId}${result.goal ? ' with the brief as its goal' : ''}. Reach it with network.send.`,
          },
        ],
        details: result,
      };
    },
  };
}
export function parseSetDecisionBoundaryInput(raw: unknown): SetDecisionBoundaryInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('setDecisionBoundary input must be an object.');
  }
  const params = raw as Record<string, unknown>;
  const extra = Object.keys(params).filter((key) => !['decisionBoundary', 'expectedRevision'].includes(key));
  if (extra.length) throw new Error(`Unknown field: ${extra.join(', ')}.`);
  if (!('decisionBoundary' in params)) throw new Error('decisionBoundary is required (string or null).');
  const rawBoundary = params.decisionBoundary;
  let decisionBoundary: string | null;
  if (rawBoundary === null) {
    decisionBoundary = null;
  } else if (typeof rawBoundary === 'string') {
    const trimmed = rawBoundary.trim();
    if (trimmed.length > DECISION_BOUNDARY_MAX) {
      throw new Error(`decisionBoundary must be at most ${DECISION_BOUNDARY_MAX} characters.`);
    }
    decisionBoundary = trimmed === '' ? null : trimmed;
  } else {
    throw new Error('decisionBoundary must be plain text or null.');
  }
  let expectedRevision: number | undefined;
  if (params.expectedRevision !== undefined) {
    if (
      typeof params.expectedRevision !== 'number' ||
      !Number.isSafeInteger(params.expectedRevision) ||
      params.expectedRevision < 0
    ) {
      throw new Error('expectedRevision must be a non-negative integer.');
    }
    expectedRevision = params.expectedRevision;
  }
  return {
    decisionBoundary,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

export async function setOwnDecisionBoundary(
  options: CoordinatorSessionsOptions,
  raw: unknown,
  signal?: AbortSignal,
): Promise<SetDecisionBoundaryResult> {
  signal?.throwIfAborted();
  if (options.provenance() !== COORDINATOR_SESSION_PROVENANCE) {
    throw new Error('Only the live foreground incumbent coordinator of a workspace can update its decision boundary.');
  }
  const coordination = options.coordination();
  if (!coordination?.setDecisionBoundary) {
    throw new Error('This host does not support updating workspace decision boundaries.');
  }
  const request = parseSetDecisionBoundaryInput(raw);
  return await coordination.setDecisionBoundary(request);
}

export function createSetDecisionBoundaryTool(
  options: CoordinatorSessionsOptions,
): PoHeadlessTool<typeof SetDecisionBoundaryParamsSchema> {
  return {
    name: SET_DECISION_BOUNDARY_TOOL_NAME,
    effect: 'write',
    label: 'Set decision boundary',
    mainAgentOnly: true,
    description:
      'Incumbent coordinators only: publish or clear the plain-text decision boundary for your own workspace seat.',
    parameters: SetDecisionBoundaryParamsSchema,
    promptGuidelines: [
      'Use sessions.setDecisionBoundary (or set_decision_boundary without code mode) to describe which decisions your own workspace seat owns. Never target another workspace.',
    ],
    executionMode: 'serial',
    async execute(_id, parameters, signal) {
      const result = await setOwnDecisionBoundary(options, parameters, signal);
      return {
        content: [
          {
            type: 'text',
            text:
              result.decisionBoundary === null
                ? `Cleared decision boundary for workspace ${result.workspaceId} (revision ${result.decisionBoundaryRevision}).`
                : `Updated decision boundary for workspace ${result.workspaceId} (revision ${result.decisionBoundaryRevision}).`,
          },
        ],
        details: result,
      };
    },
  };
}
