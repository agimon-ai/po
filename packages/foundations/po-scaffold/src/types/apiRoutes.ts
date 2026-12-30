// Type-only imports: the browser bundle loads this file and may not import po-core/web at runtime.
import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type {
  ScaffoldRemoveOutcome,
  ScaffoldSetBaseline,
  ScaffoldSetOrigin,
  ScaffoldSetScope,
  ScaffoldSetView,
  ScaffoldTemplateRemovalOutcome,
} from './scaffold';

/** What the host level is: this computer, or the caller's org on a hosted service. */
export type ScaffoldHostKind = 'computer' | 'org';

/** What the Settings pages read: every set visible at this mount, and the scope their changes land in. */
export interface ScaffoldSetsPayload {
  readonly scope: ScaffoldSetScope;
  /** Present where the host level has a folder this caller may change. */
  readonly host?: ScaffoldHostKind;
  /** True where the caller has a level of their own, which list switches then change. */
  readonly personal?: boolean;
  readonly sets: readonly ScaffoldSetView[];
}

/** What removing one set would do, read before the person confirms; `baseline` goes back with the remove. */
export interface ScaffoldRemovalPayload {
  readonly outcome: ScaffoldRemoveOutcome;
  /** Where the set that stays comes from; null when nothing else has the id. */
  readonly activeAfter: ScaffoldSetOrigin | null;
  readonly files: readonly string[];
  readonly baseline: ScaffoldSetBaseline;
  /** Per-template outcomes when removing a set or extending overlay. */
  readonly templateOutcomes?: readonly ScaffoldTemplateRemovalOutcome[];
}

/**
 * The Settings API, as data. The build reads the base path and scopes off the
 * api/ folders and generates generated/client.ts.
 */
export const routes = {
  listSets: {
    method: 'GET',
    path: '/sets',
    response: undefined as unknown as ApiResponseOf<ScaffoldSetsPayload>,
  },
  /** Body `{ id, enabled, scope? }`: turns a set on or off for agents at this mount's scope, or another it offers. */
  setEnabled: {
    method: 'PUT',
    path: '/sets/enabled',
    response: undefined as unknown as ApiResponseOf<ScaffoldSetsPayload>,
  },
  /** What removing a set would change, without removing it. */
  prepareRemove: {
    method: 'GET',
    path: '/sets/removal',
    query: ['id', 'scope'],
    response: undefined as unknown as ApiResponseOf<ScaffoldRemovalPayload>,
  },
  /**
   * Removes a set saved at this mount's scope, or at `scope` where the mount offers it. `baseline` is the JSON of
   * the one `prepareRemove` returned; a set that changed since answers 409 and stays.
   */
  removeSet: {
    method: 'DELETE',
    path: '/sets',
    query: ['id', 'scope', 'baseline'],
    response: undefined as unknown as ApiResponseOf<ScaffoldSetsPayload>,
  },
} as const satisfies ApiRoutes;
