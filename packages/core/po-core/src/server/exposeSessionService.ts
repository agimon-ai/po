import { Equal } from 'effect';

import {
  type PoHubSessionPromptOptions,
  type PoHubSessionService,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '../exports/hubChannel';
import type { PoApiContext } from '../schemas/packageApi';
import { filterPackageSessionEnvironment, type PoProfileLaunchGrantsService } from '../schemas/profileLaunchGrants';
import type { PoWorkflowContextService } from '../schemas/workflow';

export type SessionProfileSource = string | null | (() => string | null | undefined);

/** Only the source-verified workflow package projects the author's step selection. */
export const WORKFLOW_PACKAGE = '@agimon-ai/po-workflow';

/** The workflow-specific service, keyed by the shared restricted one. */
const workflowServices = new WeakMap<PoHubSessionService, PoHubSessionService>();

/**
 * The context a source-verified workflow package reads. The copy is flat, with every field its own, so the
 * step permissions survive a later context copy as well as the generation fence.
 */
export function workflowContext(context: PoApiContext): PoApiContext {
  const service = context.sessionService && workflowServices.get(context.sessionService);
  if (service === undefined) return context;
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(context),
      sessionService: { value: service, enumerable: true, configurable: true, writable: true },
    },
  ) as PoApiContext;
}

export interface ExposeSessionServiceOptions {
  readonly sessionProfile?: SessionProfileSource;
  readonly resolveLaunchGrants: () => PoProfileLaunchGrantsService | undefined;
}

/**
 * Wraps the host session service before exposing it to session-scoped package callers:
 * - strips caller-supplied startedBy
 * - blocks selection.preset and selection.domains overrides (tools narrowing allowed); see `workflowContext`
 *   for the workflow package, which can name a preset and supply domains on its own steps
 * - requires a valid, unexpired profileGrant when selecting a foreign profile
 * - filters environment keys against the harness and token denylist
 * - binds child lifecycle methods to this parent session
 */
export function exposeSessionService(
  owning: PoHubSessionService | undefined,
  sessionId: string,
  options: ExposeSessionServiceOptions,
): PoHubSessionService | undefined {
  if (owning === undefined) return undefined;
  const restricted = wrapSessionService(owning, sessionId, options, false);
  workflowServices.set(restricted, wrapSessionService(owning, sessionId, options, true));
  return restricted;
}

/** The workflow engine revalidates the allocation before each attempt. Never infer a grant from a profile name. */
function matchesStepAllocation(step: PoWorkflowContextService, profile: string): boolean {
  const { identity, allocation, config, job } = step;
  if (identity?.kind !== 'profile' || identity.profile !== profile || !allocation) return false;
  const { kind: _kind, roles, definitionRevision, scope, ...binding } = identity;
  const { requirements } = allocation;
  return (
    definitionRevision === config.revision &&
    requirements.revision === config.revision &&
    Equal.equals(requirements.definition, config.definition) &&
    Equal.equals(scope, allocation.scope) &&
    allocation.profiles.some((candidate) => Equal.equals(candidate, binding)) &&
    roles.length > 0 &&
    requirements.groups.some((group) => group.job === job && Equal.equals(group.roles, roles)) &&
    roles.every((role) => allocation.assignments[role] === identity.ref)
  );
}

function wrapSessionService(
  owning: PoHubSessionService,
  sessionId: string,
  options: ExposeSessionServiceOptions,
  verifiedWorkflow: boolean,
): PoHubSessionService {
  const parent = { parentSessionId: sessionId };
  const readExecutionState = owning.readExecutionState?.bind(owning);
  const readMessages = owning.readMessages?.bind(owning);
  const prompt = owning.prompt?.bind(owning);
  const abort = owning.abort?.bind(owning);
  const steer = owning.steer?.bind(owning);
  const release = owning.release?.bind(owning);
  const canCommunicate = owning.canCommunicate?.bind(owning);
  const mentions = owning.mentions;
  return {
    create: async ({ startedBy: _startedBy, profileGrant, ...request }) => {
      if (!verifiedWorkflow && request.selection?.preset !== undefined) {
        throw new Error('Package callers cannot override selection.preset.');
      }
      const step =
        verifiedWorkflow &&
        request.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE &&
        request.interaction === 'unattended' &&
        request.parentSessionId === sessionId &&
        request.workflowContext?.run.ownerSessionId === sessionId
          ? request.workflowContext
          : undefined;
      if (!step && request.selection?.domains !== undefined) {
        throw new Error('Package callers cannot override selection.domains; narrow capabilities with tools instead.');
      }
      const requestedProfile = request.selection?.profile;
      if (typeof requestedProfile === 'string') {
        const ownProfile =
          typeof options.sessionProfile === 'function' ? options.sessionProfile() : options.sessionProfile;
        const isOwnProfile = typeof ownProfile === 'string' && ownProfile.length > 0 && requestedProfile === ownProfile;
        if (!isOwnProfile) {
          const token = typeof profileGrant === 'string' ? profileGrant.trim() : '';
          const admitted = profileGrant === undefined && step && matchesStepAllocation(step, requestedProfile);
          if (!admitted && token === '') {
            throw new Error(`Launching foreign profile '${requestedProfile}' requires a valid profileGrant.`);
          }
          const launchGrants = options.resolveLaunchGrants();
          if (launchGrants === undefined) {
            throw new Error(
              `Launching foreign profile '${requestedProfile}' failed: profile launch grant service is unavailable.`,
            );
          }
          const verdict = launchGrants.verify({
            token: admitted
              ? launchGrants.issueForWorkflow({
                  profile: requestedProfile,
                  parentSessionId: sessionId,
                  runId: step.run.runId,
                  job: step.job,
                }).token
              : token,
            ...(admitted ? { packageName: WORKFLOW_PACKAGE, consume: true } : {}),
            profile: requestedProfile,
            parentSessionId: sessionId,
          });
          if (!verdict.valid) {
            throw new Error(`Launching foreign profile '${requestedProfile}' refused (${verdict.reason}).`);
          }
        }
      }
      const filteredEnvironment = filterPackageSessionEnvironment(request.environment);
      const { environment: _environment, ...rest } = request;
      return owning.create({
        ...rest,
        ...(filteredEnvironment === undefined ? {} : { environment: filteredEnvironment }),
      });
    },
    close: (id) => owning.close(id),
    isLive: (id) => owning.isLive(id),
    ...(readExecutionState && { readExecutionState: (id: string) => readExecutionState(id, parent) }),
    ...(readMessages && {
      readMessages: (id: string, opts?: { readonly limit?: number }) =>
        readMessages(id, { ...(opts?.limit === undefined ? {} : { limit: opts.limit }), ...parent }),
    }),
    // A session may drive only the children it started, never its parent or a sibling.
    ...(prompt && {
      prompt: (id: string, text: string, opts?: PoHubSessionPromptOptions) =>
        prompt(id, text, { ...(opts?.signal === undefined ? {} : { signal: opts.signal }), ...parent }),
    }),
    ...(abort && { abort: (id: string) => abort(id, parent) }),
    ...(steer && { steer: (id: string, message: string) => steer(id, message, parent) }),
    ...(release && {
      release: (id, opts) =>
        release(id, { ...(opts?.onlyIfIdle === undefined ? {} : { onlyIfIdle: opts.onlyIfIdle }), ...parent }),
    }),
    ...(canCommunicate && { canCommunicate: (src: string, dst: string) => canCommunicate(src, dst) === true }),
    // A session reads and changes only its own mentions.
    ...(mentions && {
      mentions: {
        list: (src: string) => (src === sessionId ? mentions.list(src) : { active: [], expired: [] }),
        expire: (src: string) => {
          if (src === sessionId) mentions.expire(src);
        },
        restore: (src: string, dst: string) => src === sessionId && mentions.restore(src, dst),
      },
    }),
  };
}
