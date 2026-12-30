import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PO_BROWSE_MANAGER_SERVICE, PO_BROWSE_SERVICE, PROFILE_RUNTIME_SERVICE } from '../constants/browse';
import type { PoBrowseService } from '../services/browse/type';
import type { BrowseManager } from '../services/browseManager/type';
import type { ProfileRuntimeView } from '../services/profileBrowserAdapter/type';

/** Bound once at the host level; every session's bound browser comes from the same manager. */
export const BROWSE_MANAGER_CONTRACT = defineServiceContract<BrowseManager>()(PO_BROWSE_MANAGER_SERVICE, {
  scope: 'host',
  description: 'The one manager that owns bound browsers, one per profile directory, for every session.',
});

/** What another package injects to drive this session's browser. The routed contract file describes it. */
export const BROWSE_CONTRACT = defineServiceContract<PoBrowseService>()(PO_BROWSE_SERVICE, {
  scope: 'session',
  description:
    "Drive this session's browser through a narrow facade: navigate, snapshot, click, fill, screenshot and download.",
});

/**
 * The slice of po-profile's session runtime the browser reads, resolved by name on every call so a session
 * without po-profile browses unbound. Switch to po-profile's own contract once it exports one.
 */
export const BROWSE_PROFILE_RUNTIME_CONTRACT = defineServiceContract<ProfileRuntimeView>()(PROFILE_RUNTIME_SERVICE, {
  scope: 'session',
  description: 'The session profile runtime, read by the browser for launch defaults and sensitive input.',
});

/** The slice of po-artifact's storage the browser writes screenshots and downloads into. */
export interface BrowseArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}

/** Resolved by name, so po-browse runs without po-artifact; switch to its own contract once its dist exports one. */
export const BROWSE_ARTIFACTS_CONTRACT = defineServiceContract<BrowseArtifactStorage>()('po/artifacts', {
  scope: 'host',
  description: 'Artifact storage, read by the browser to place session screenshots and downloads.',
});
