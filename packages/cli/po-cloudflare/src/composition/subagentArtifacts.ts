import { artifactRoot } from '@agimon-ai/po-artifact/artifactFiles';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { artifactPath } from './artifactPath';
import { COMPUTER_MAX_FILE_BYTES, type FileRoute, type WorkspaceRows } from './computerFileStore';
import { DO_HOME } from './doFileSystem';
import { mountedKey } from './r2Keys';
import type { SubagentWorkspace } from './subagents';

/** Both identities are fixed by the parent. Only a validated suffix crosses mounts. */
export function artifactMount(parentId: string, runId: string) {
  const parent = artifactRoot(artifactPath, parentId, {}, DO_HOME);
  const child = artifactRoot(artifactPath, runId, {}, DO_HOME);
  return {
    toParent: (target: string) => mountedKey(child, parent + '/', target),
    toChild: (target: string) => mountedKey(parent, child + '/', target),
  };
}

export function parentArtifactRoute(workspace: () => SubagentWorkspace | undefined, runId: string): FileRoute {
  return {
    root: artifactRoot(artifactPath, runId, {}, DO_HOME),
    rows: parentWorkspaceRows(workspace, COMPUTER_MAX_FILE_BYTES),
  };
}

/** Child side: workspace and artifact rows from the parent, through whichever capability the parent last handed over. */
export function parentWorkspaceRows(
  workspace: () => SubagentWorkspace | undefined,
  maxFileBytes: number,
): WorkspaceRows {
  const parent = () => {
    const current = workspace();
    if (!current) throw new Error('The parent session is not connected, so its files are unavailable.');
    return current;
  };
  return {
    maxFileBytes: () => maxFileBytes,
    get: (target) => parent().get(target),
    children: (directory) => parent().children(directory),
    openRange: (row, offset, length) => parent().openRange(row, offset, length),
    load: (row) => parent().load(row),
    put: async (target, kind, content, onlyNew) => {
      if ((await parent().put(target, kind, content, onlyNew)) === false) throw new DestinationTaken({ target });
    },
    delete: (target) => parent().delete(target),
    move: async (source, destination, onlyNew) => {
      if (!(await parent().move(source, destination, onlyNew))) throw new DestinationTaken({ target: destination });
    },
  };
}
