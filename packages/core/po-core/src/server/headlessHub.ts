import { createHubApiState } from './headlessHubApi';
import { createHubApiScopes } from './headlessHubApiScopes';
import { createHubApiSessions } from './headlessHubApiSessions';
import { createHubChannels } from './headlessHubChannels';
import { createHubCommunication } from './headlessHubCommunication';
import { createHubCore } from './headlessHubCore';
import { createHubLifecycle, installHubSessionService } from './headlessHubLifecycle';
import { createHubMentions } from './headlessHubMentions';
import { createHubPolicy } from './headlessHubPolicy';
import { createHubRegister } from './headlessHubRegister';
import { createHubScopes, createHubShutdown } from './headlessHubScopes';
import { createHeadlessHubData, type HeadlessHubState } from './headlessHubState';
import type { HeadlessHub, HeadlessHubOptions } from './headlessHubTypes';

export { bindNodeConsultStorage } from './nodeConsultStorage';
export { makeSavedSessionServices } from './savedSessionServices';
export { makeDiResourceIssues } from '@agimon-ai/po-di/readiness';
export type {
  HeadlessHub,
  HeadlessHubEvent,
  HeadlessHubOptions,
  HeadlessHubSession,
  HeadlessProfileIdentity,
  HeadlessSessionProfile,
  HeadlessWorkspace,
  HeadlessWorkspaceAdmission,
  HeadlessWorkspaceSandboxState,
  NotificationDeliveryReceipt,
  ResolvedSessionProfileIdentity,
  SessionProfileIdentityOutcome,
  SessionProfileIdentityResolutionInput,
} from './headlessHubTypes';

/** Owns direct, same-process session and channel state for presentation adapters. */
export function createHeadlessHub(options: HeadlessHubOptions): HeadlessHub {
  // The closures below share this one state object, so a reassigned field stays visible to every one of them.
  const hub = {
    ...createHeadlessHubData(options),
    refreshEpoch: 0,
    activeProfileRefresh: undefined,
    profileRefreshPending: false,
    closed: false,
    closing: undefined,
    globalScope: undefined,
    homeBumpQueued: false,
    publishing: false,
  } as HeadlessHubState;
  Object.assign(hub, createHubCore(hub));
  Object.assign(hub, createHubPolicy(hub));
  Object.assign(hub, createHubCommunication(hub));
  Object.assign(hub, createHubMentions(hub));
  Object.assign(hub, createHubChannels(hub));
  Object.assign(hub, createHubLifecycle(hub));
  Object.assign(hub, createHubRegister(hub));
  installHubSessionService(hub);
  Object.assign(hub, createHubScopes(hub));
  Object.assign(hub, createHubShutdown(hub));
  return { ...createHubApiState(hub), ...createHubApiSessions(hub), ...createHubApiScopes(hub) };
}
