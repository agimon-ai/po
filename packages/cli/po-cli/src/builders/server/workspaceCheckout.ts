import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import { cliHost } from '../../bin/hostBootstrap';
import { resolveWorkspaceRoot } from '../../composition/repository';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

const { identifyWorkspaceAsync, readWorkspaceMarkerAsync } = cliHost.drivers.workspace;

/**
 * The recorded workspace a directory's checkout belongs to: its root, a
 * subdirectory, or a worktree whose git data names it. An exact root match wins
 * without reading the checkout's marker. Undefined for a
 * directory that is not a checkout of any recorded workspace, or whose
 * workspace root has gone, so a caller never admits a new workspace by accident.
 */
export async function checkoutWorkspaceId(
  records: readonly { id: string; root: string; repositoryId?: string; declaration?: string }[],
  cwd: string,
  preferredWorkspaceId?: string,
): Promise<string | undefined> {
  let target: string;
  try {
    // Walk the target's real ancestors, never a symlink's lexical checkout.
    target = await getFs().realpath(cwd);
  } catch {
    // An unavailable directory cannot establish workspace membership.
    return undefined;
  }
  const checkoutRoot = await resolveWorkspaceRoot(target);
  const preferred = records.find((record) => record.id === preferredWorkspaceId);
  if (preferred?.root === checkoutRoot) return preferred.id;
  const exact =
    records.find((record) => record.root === checkoutRoot && record.declaration === undefined) ??
    records.find((record) => record.root === checkoutRoot);
  if (exact !== undefined) return exact.id;
  const marker = await readWorkspaceMarkerAsync(checkoutRoot);
  const identity = await identifyWorkspaceAsync({
    records,
    checkoutRoot,
    marker,
    declaration: preferred?.declaration,
  });
  if (identity.moved || !records.some((record) => record.id === identity.id)) return undefined;
  if (preferred !== undefined)
    return identity.id === preferred.id && (preferred.repositoryId ?? preferred.id) === marker
      ? preferred.id
      : undefined;
  return identity.id;
}
