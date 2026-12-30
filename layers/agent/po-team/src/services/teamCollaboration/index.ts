import { PO_BACKGROUND_WORK_CONTRACT, type PoBackgroundWorkService } from '@agimon-ai/po-core/backgroundWork';
import {
  PO_EXTENSION_RUNNER_SESSION_CONTRACT,
  type PoExtensionRunnerSessionService,
} from '@agimon-ai/po-core/extensionRunnerHost';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerScope, PoServerScopeService, PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import {
  type DelegationCancel,
  type DelegationRequest,
  type DelegationResult,
  type DelegationStarted,
  type DelegationUpdate,
  PO_DELEGATION_CANCELLED_EVENT,
  PO_DELEGATION_CONTRACT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_REQUESTED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_UPDATED_EVENT,
  type PoDelegationService,
} from '@agimon-ai/po-session/delegation';

import { PO_SUBAGENT_POLICY_CONTRACT, type PoSubagentPolicyService } from '../../schemas/subagentPolicy';
import type { SubagentCapabilityPolicyStore } from '../../schemas/team/capabilityCeiling';
import type { AsyncJobTracker } from '../asyncJobTracker';
import type { DelegationBridge, DelegationSessionContext } from '../delegationBridge';
import { registerDirectRunBackgroundWork } from '../directRunBackgroundWork';
import { createSubagentPolicyService } from '../subagentPolicyService';

export interface TeamCollaborationPluginConfig {
  readonly session: DelegationSessionContext & {
    readonly cwd: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
  };
  readonly directRunTracker: AsyncJobTracker;
  readonly delegation: DelegationBridge;
  readonly policies: SubagentCapabilityPolicyStore;
  readonly observeDelegation?: (observation: TeamDelegationObservation) => void;
  /** When false, the caller manages background-work provider registration across late bind/unbind. */
  readonly manageBackgroundWork?: boolean;
}

export type TeamDelegationObservation =
  | { readonly kind: 'requested'; readonly event: DelegationRequest }
  | { readonly kind: 'started'; readonly event: DelegationStarted }
  | { readonly kind: 'updated'; readonly event: DelegationUpdate }
  | { readonly kind: 'finished'; readonly event: DelegationResult }
  | { readonly kind: 'cancelled'; readonly event: DelegationCancel };

/**
 * The scope Team collaboration mounts in: the session plugin scope (`provide`) or a Pi session root
 * (`bind`), adapted to one `publish` that resolves with the binding's release.
 */
export interface TeamCollaborationScope extends Pick<PoServerScopeService, 'resolve' | 'on' | 'emit'> {
  publish<T>(contract: PoServiceContract<T>, value: T): Promise<() => Promise<void>>;
}

/** Adapts the plugin scope service a root yields. */
export function pluginCollaborationScope(
  scope: Pick<PoServerScopeService, 'resolve' | 'on' | 'emit' | 'provide'>,
): TeamCollaborationScope {
  return {
    resolve: (contract) => scope.resolve(contract),
    on: (event, listener) => scope.on(event, listener),
    emit: (event, payload) => scope.emit(event, payload),
    publish: (contract, value) => scope.provide(contract, value),
  };
}

/** Adapts a Pi session root (`connectPoExtensionRunnerHost(...).root`). */
export function rootCollaborationScope(
  root: Pick<PoServerScope, 'resolve' | 'on' | 'emit' | 'bind'>,
): TeamCollaborationScope {
  return {
    resolve: (contract) => root.resolve(contract),
    on: (event, listener) => root.on(event, listener),
    emit: (event, payload) => root.emit(event, payload),
    publish: (contract, value) => root.bind(contract, value),
  };
}

/** Mount every Team-owned collaboration capability in one session scope. Resolves with its release. */
export async function mountTeamCollaboration(
  scope: TeamCollaborationScope,
  config: TeamCollaborationPluginConfig,
): Promise<() => Promise<void>> {
  const manageBackgroundWork = config.manageBackgroundWork !== false;
  const backgroundWork: PoBackgroundWorkService | undefined = manageBackgroundWork
    ? scope.resolve(PO_BACKGROUND_WORK_CONTRACT)
    : undefined;
  if (manageBackgroundWork && backgroundWork === undefined) {
    throw new Error('Team requires the Po Session foundation.');
  }
  const subagentPolicy: PoSubagentPolicyService = createSubagentPolicyService(config.policies);
  const delegation: PoDelegationService = config.delegation.createService(scope, config.session);
  const cleanups: Array<() => void | Promise<void>> = [
    () => {
      config.delegation.abandonAll();
      config.policies.clear();
    },
  ];
  const release = () => runCleanups(cleanups.splice(0).reverse(), 'Team collaboration cleanup failed.');
  try {
    if (backgroundWork !== undefined) {
      cleanups.push(
        registerDirectRunBackgroundWork(
          backgroundWork,
          config.session.sessionId,
          config.directRunTracker,
          config.delegation,
        ),
      );
    }
    cleanups.push(await scope.publish(PO_SUBAGENT_POLICY_CONTRACT, subagentPolicy));
    cleanups.push(await scope.publish(PO_DELEGATION_CONTRACT, delegation));
    const observe = config.observeDelegation;
    if (observe) {
      cleanups.push(
        scope.on(PO_DELEGATION_REQUESTED_EVENT, (event) => observe({ kind: 'requested', event })),
        scope.on(PO_DELEGATION_STARTED_EVENT, (event) => observe({ kind: 'started', event })),
        scope.on(PO_DELEGATION_UPDATED_EVENT, (event) => observe({ kind: 'updated', event })),
        scope.on(PO_DELEGATION_FINISHED_EVENT, (event) => observe({ kind: 'finished', event })),
        scope.on(PO_DELEGATION_CANCELLED_EVENT, (event) => observe({ kind: 'cancelled', event })),
      );
    }
  } catch (error) {
    await release();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  return release;
}

/** A Pi session root: the scope collaboration binds into and where the extension runner session service appears. */
export type TeamCollaborationRoot = Pick<PoServerScope, 'resolve' | 'on' | 'emit' | 'bind' | 'follow'> &
  Partial<Pick<PoServerScopeService, 'followDeferredDestructive'>>;

export interface TeamCollaborationMount {
  /** Owns mounts in `root`; the returned stop retires the mount and refuses later ones. */
  attach(this: void, root: TeamCollaborationRoot): () => Promise<void>;
  mount(config: TeamCollaborationPluginConfig, sessionManager: object): Promise<void>;
  dispose(): Promise<void>;
}

/** Owns replacement collaboration mounts in a Pi session root, retiring one tied to a session that leaves. */
export function createTeamCollaborationMount(
  mountIn: typeof mountTeamCollaboration = mountTeamCollaboration,
): TeamCollaborationMount {
  let owner: TeamCollaborationRoot | undefined;
  let session: PoExtensionRunnerSessionService | undefined;
  let mountedSession: PoExtensionRunnerSessionService | undefined;
  let revision = 0;
  let mounted: (() => Promise<void>) | undefined;
  let disposed = false;
  let pending: Promise<void> = Promise.resolve();
  const retire = (): Promise<void> => {
    const previous = mounted;
    mounted = undefined;
    mountedSession = undefined;
    const next = pending.then(async () => {
      await previous?.();
    });
    pending = next.catch(() => undefined);
    return next;
  };
  const dispose = async (): Promise<void> => {
    revision += 1;
    await retire();
  };
  return {
    attach(root) {
      owner = root;
      const follow =
        root.followDeferredDestructive !== undefined
          ? root.followDeferredDestructive.bind(root)
          : root.follow.bind(root);
      const stopFollow = follow(PO_EXTENSION_RUNNER_SESSION_CONTRACT, (service) => {
        session = service;
        return () => {
          if (session !== service) return;
          session = undefined;
          // A session-tied mount leaves with its session; pending serializes drain with mount/stop.
          if (mountedSession === service) {
            void dispose().catch(() => undefined);
          }
        };
      });
      return async () => {
        stopFollow();
        disposed = true;
        owner = undefined;
        await dispose();
      };
    },
    async mount(config, sessionManager) {
      const ownRevision = ++revision;
      await retire();
      if (ownRevision !== revision) throw new Error('Team collaboration mount was superseded.');
      if (!owner || disposed) throw new Error('Team collaboration service is not mounted.');
      const tied = session?.context.sessionManager === sessionManager ? session : undefined;
      const release = await mountIn(rootCollaborationScope(owner), config);
      if (ownRevision !== revision || disposed) {
        await release();
        throw new Error('Team collaboration mount was superseded.');
      }
      mounted = release;
      mountedSession = tied;
    },
    dispose,
  };
}
