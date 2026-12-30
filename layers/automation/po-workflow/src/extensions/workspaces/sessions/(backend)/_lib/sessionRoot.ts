import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessHook,
  PoHeadlessResource,
  PoHeadlessTool,
  PoHeadlessToolRestriction,
} from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Context } from 'effect';

import type { WorkflowRuntimeContext } from '../../../../../services/workflowRuntime/type';

export const ALLOCATION_UPGRADE_REQUIRED = 'The identity provider requires an explicit-allocation upgrade.';

/** One session's workflow runtime and the surfaces its routed files hand to the host. */
export interface WorkflowSessionRoot {
  readonly runtime: WorkflowRuntimeContext;
  readonly api?: readonly PoApi[];
  readonly tools?: readonly PoHeadlessTool[];
  readonly commands?: readonly PoHeadlessCommand[];
  readonly hooks?: readonly PoHeadlessHook[];
  readonly resources?: readonly PoHeadlessResource[];
  readonly activities?: readonly PoHeadlessActivity[];
  readonly toolRestrictions?: readonly PoHeadlessToolRestriction[];
}

/** The session root's id; its value key is shared so the root's own activity can read it. */
export const WORKFLOW_SESSION_ROOT_ID = '@agimon-ai/po-workflow/session';

/** The same Effect key `defineRoot` builds for `WORKFLOW_SESSION_ROOT_ID`. */
export const WorkflowSessionRootKey = Context.Service<
  PoRootIdentity<typeof WORKFLOW_SESSION_ROOT_ID>,
  WorkflowSessionRoot
>(WORKFLOW_SESSION_ROOT_ID);
