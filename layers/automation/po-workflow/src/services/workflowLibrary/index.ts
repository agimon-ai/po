import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkflowDefinitionRef, PoWorkflowDefinitionSource } from '@agimon-ai/po-core/workflow';
import type { Path } from 'effect';

import { relative } from '../workflowHost/path';

/** Bound at host scope by a host that keeps workflows outside the session's repository; a computer binds nothing. */
export const PO_WORKFLOW_LIBRARY_SERVICE = 'po/workflow-library';

const REPO_SOURCE = 'repo';

/**
 * Workflow folders beside the repository, such as Po Cloud's org and personal sets. Each folder is a named source, so a
 * run started from one is recorded and admitted by that source's name rather than as a path outside the repository.
 */
export interface WorkflowLibrary {
  readonly sources: readonly PoWorkflowDefinitionSource[];
}

export const PO_WORKFLOW_LIBRARY_CONTRACT = defineServiceContract<WorkflowLibrary>()(PO_WORKFLOW_LIBRARY_SERVICE, {
  scope: 'host',
  description: 'Named workflow folders a host keeps beside the repository, such as org and personal sets.',
});

export function readWorkflowLibrary(
  scope: Pick<PoServerScopeService, 'resolve'> | undefined,
): readonly PoWorkflowDefinitionSource[] {
  const library = scope?.resolve(PO_WORKFLOW_LIBRARY_CONTRACT);
  return (library?.sources ?? []).filter((entry) => entry.source !== REPO_SOURCE);
}

/** The library source a workflow file lives in, if any. */
export function librarySourceOf(
  workflowPath: string,
  library: readonly PoWorkflowDefinitionSource[] | undefined,
): PoWorkflowDefinitionSource | undefined {
  return library?.find((entry) => workflowPath.startsWith(`${entry.directory}/`));
}

/** The definition a workflow file names: its library source's when it lives in one, else the repository's. */
export function workflowDefinitionRef(
  workflowPath: string,
  repoRoot: string,
  library?: readonly PoWorkflowDefinitionSource[],
  path?: Path.Path,
): PoWorkflowDefinitionRef {
  const owner = librarySourceOf(workflowPath, library) ?? { source: REPO_SOURCE, directory: repoRoot };
  // Effect's logical POSIX keys cannot represent native drive or UNC semantics.
  const key =
    path &&
    [owner.directory, workflowPath].every(
      (part) => part.startsWith('/') && !part.startsWith('//') && !part.includes('\\'),
    )
      ? path.relative(owner.directory, workflowPath)
      : relative(owner.directory, workflowPath);
  return { source: owner.source, key: key.split('\\').join('/') };
}
