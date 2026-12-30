import type { WorkspaceCoordinationDeclaration } from '@agimon-ai/po-config';
import { readWorkspaceDeclarations } from '@agimon-ai/po-config/config';
import type { WorkspaceCoordination, WorkspaceDelegationAuthorityApi } from '@agimon-ai/po-core/apiContracts';
import type { HeadlessSessionLaunch } from '@agimon-ai/po-core/headlessSessionHost';
import { type WorkspaceRecord } from '@agimon-ai/po-core/history';
import type { PoWorkspaceReportsTo } from '@agimon-ai/po-core/hubChannel';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { Base64Url } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';

const { identifyWorkspaceAsync, readWorkspaceMarkerAsync } = cliHost.drivers.workspace;

export interface WorkspaceAdmissionOptions {
  /** Assigned only by the host's workspace-free session allocator. */
  kind?: 'session';
  name?: string;
  declaration?: string;
  instructions?: string;
  /** Internal readmission of a stored record, without reimporting repository policy. */
  workspaceId?: string;
}

/** Declaration association must stay on its source root, including after a YAML edit or restore. */
export async function assertWorkspaceDeclarationRoot(
  files: FileSystem,
  root: string,
  declaration: { name: string; path?: string },
): Promise<void> {
  if (declaration.path === undefined) return;
  const target = cliHost.path.resolve(root, declaration.path);
  const declaredRoot = getOrThrow(await files.canonicalPath(target, BACKGROUND_CONTEXT));
  // ponytail: cross-repository paths need durable declaration-source identity before they can retain metadata.
  if (declaredRoot !== root)
    throw new Error(
      `Workspace '${declaration.name}' must use its declaration repository root (path: .); subfolder and cross-repository paths are not supported.`,
    );
}

/** Refresh validates associations again, since an admitted declaration can change its path later. */
export async function readAdmittedWorkspaceDeclarations(
  files: FileSystem,
  root: string,
  records: readonly WorkspaceRecord[],
) {
  const result = await readWorkspaceDeclarations({
    path: cliHost.path,
    fs: files,
    repositoryRoot: root,
    context: BACKGROUND_CONTEXT,
  });
  const associated = new Set(records.filter((record) => record.root === root).map((record) => record.declaration));
  await Promise.all(
    result.declarations
      .filter((entry) => associated.has(entry.name))
      .map((entry) => assertWorkspaceDeclarationRoot(files, root, entry)),
  );
  return result;
}

/** A broken remembered workspace must not prevent unrelated workspaces or the server from starting. */
export async function refreshRememberedWorkspaceDeclarations(
  records: readonly WorkspaceRecord[],
  refresh: (root: string) => Promise<void>,
  onNotice: (message: string) => void,
): Promise<void> {
  const roots = new Set(records.filter((record) => record.sandbox === undefined).map((record) => record.root));
  await Promise.all(
    [...roots].map(async (root) => {
      try {
        await refresh(root);
      } catch (error) {
        onNotice(
          `Workspace declarations at '${root}' are unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
}

/**
 * The host workspace ids a repository's coordination block names for `coordinator`, or why it names none. Only
 * workspaces already admitted on the coordinator's own root count; nothing is admitted, created or promoted.
 */
export function resolveCoordinationMembers(
  records: readonly WorkspaceRecord[],
  coordinator: WorkspaceRecord,
  coordination: WorkspaceCoordinationDeclaration | undefined,
): { members: string[] } | { error: string } {
  const label = coordinator.name ?? coordinator.id;
  if (coordinator.kind === 'session' || coordinator.sandbox !== undefined)
    return { error: `Workspace '${label}' cannot coordinate a repository.` };
  if (coordination === undefined || coordinator.declaration !== coordination.coordinator)
    return { error: `Workspace '${label}' is not the coordinator its repository declares.` };
  const declared = (name: string) =>
    records.filter((record) => record.root === coordinator.root && record.declaration === name);
  if (declared(coordination.coordinator).length !== 1)
    return { error: `Coordinator workspace '${coordination.coordinator}' is ambiguous.` };
  const members: string[] = [];
  for (const name of coordination.members) {
    const matches = declared(name);
    if (matches.length === 0) return { error: `Member workspace '${name}' is not added on this host.` };
    if (matches.length > 1) return { error: `Member workspace '${name}' is ambiguous.` };
    const [member] = matches;
    if (member.kind === 'session' || member.sandbox !== undefined)
      return { error: `Member workspace '${name}' cannot join repository coordination.` };
    members.push(member.id);
  }
  return { members };
}

/**
 * Who each member workspace reports to, from the owner's approvals checked against what the repository declares
 * now. Drift, an unreadable declaration file or two approvals claiming one member suspend the edge rather than
 * dropping it, so Home never silently takes a managed workspace back; only clearing the approval does that.
 */
export function repositoryReporting(
  records: readonly WorkspaceRecord[],
  coordinationByRoot: ReadonlyMap<string, WorkspaceCoordinationDeclaration | undefined>,
  invalidRoots: Pick<ReadonlySet<string>, 'has'>,
): Map<string, PoWorkspaceReportsTo> {
  const reporting = new Map<string, PoWorkspaceReportsTo>();
  for (const coordinator of records) {
    const approved = coordinator.coordination?.members;
    if (approved === undefined) continue;
    const current =
      coordinator.coordination?.root !== coordinator.root || invalidRoots.has(coordinator.root)
        ? undefined
        : resolveCoordinationMembers(records, coordinator, coordinationByRoot.get(coordinator.root));
    const intact =
      current !== undefined &&
      'members' in current &&
      current.members.length === approved.length &&
      current.members.every((id) => approved.includes(id));
    for (const member of approved) {
      if (!records.some((record) => record.id === member)) continue;
      const held = reporting.get(member);
      reporting.set(
        member,
        held === undefined && intact
          ? { workspaceId: coordinator.id }
          : { workspaceId: held?.workspaceId ?? coordinator.id, suspended: true },
      );
    }
  }
  return reporting;
}

export function repositoryCoordinationReview(
  records: readonly WorkspaceRecord[],
  coordinator: WorkspaceRecord,
  declarations: ReadonlyMap<string, WorkspaceCoordinationDeclaration | undefined>,
  declarationErrors: ReadonlyMap<string, string>,
  available: ReadonlySet<string>,
  hostBinding: string,
): WorkspaceCoordination['reviews'][number] | undefined {
  const declaration = declarations.get(coordinator.root);
  const pin = coordinator.coordination;
  if (pin === undefined && (declaration === undefined || declaration.coordinator !== coordinator.declaration)) return;
  const declarationError = declarationErrors.get(coordinator.root);
  const resolved =
    declarationError === undefined
      ? resolveCoordinationMembers(records, coordinator, declaration)
      : { error: declarationError };
  const pinnedMemberIds = [...(pin?.members ?? [])];
  const proposedMemberIds = 'members' in resolved ? resolved.members : [];
  const unavailableWorkspaceIds = [coordinator.id, ...proposedMemberIds].filter((id) => !available.has(id));
  const invalidRoots = new Set(declarationErrors.keys());
  const preview = (members: readonly string[], coordination: WorkspaceRecord['coordination']) => {
    const edges = repositoryReporting(
      records.map((record) => (record.id === coordinator.id ? { ...record, coordination } : record)),
      declarations,
      invalidRoots,
    );
    return members.map((workspaceId): WorkspaceCoordination['reviews'][number]['approvePreview'][number] => {
      const edge = edges.get(workspaceId);
      return edge === undefined
        ? { workspaceId, status: 'implicit-home' }
        : {
            workspaceId,
            status: edge.suspended ? 'suspended' : 'active',
            coordinatorWorkspaceId: edge.workspaceId,
          };
    });
  };
  const affected = [...new Set([...pinnedMemberIds, ...proposedMemberIds])];
  const review = {
    coordinatorWorkspaceId: coordinator.id,
    root: coordinator.root,
    declaration,
    pinnedMemberIds,
    proposedMemberIds,
    unresolvedError: 'error' in resolved ? resolved.error : undefined,
    unavailableWorkspaceIds,
    approvePreview:
      'members' in resolved ? preview(affected, { root: coordinator.root, members: proposedMemberIds }) : [],
    clearPreview: preview(pinnedMemberIds, undefined),
    permittedActions: {
      approve: 'members' in resolved && unavailableWorkspaceIds.length === 0,
      clear: pin !== undefined,
    },
  };
  const competingClaims = records.flatMap(({ id, coordination }) => {
    if (id === coordinator.id || coordination === undefined) return [];
    const members = coordination.members.filter((member) => affected.includes(member));
    return members.length === 0 ? [] : [{ id, root: coordination.root, members }];
  });
  const digestBytes = cliHost.hostCrypto.sha256Sync?.(
    new TextEncoder().encode(JSON.stringify([hostBinding, review, pin, competingClaims])),
  );
  if (!digestBytes) throw new Error('SHA-256 is unavailable.');
  const digest = Base64Url.encode(digestBytes);
  return { ...review, reviewToken: `"${digest}"` };
}

/** Resolves admission policy without mutating records, so siblings retain their own identity and policy. */
export async function resolveWorkspaceAdmission(
  records: readonly WorkspaceRecord[],
  checkoutRoot: string,
  requested: WorkspaceAdmissionOptions,
  config: { files: FileSystem; environment: Record<string, string | undefined>; homeDirectory: string },
): Promise<{ record: WorkspaceRecord; moved: boolean; siblings: WorkspaceRecord[] }> {
  let declarationInstructions: string | undefined;
  if (requested.declaration !== undefined && requested.workspaceId === undefined) {
    if (records.some((record) => record.root === checkoutRoot && record.sandbox !== undefined))
      throw new Error('Declared workspaces cannot use a sandboxed folder.');
    const { declarations } = await readWorkspaceDeclarations({
      path: cliHost.path,
      fs: config.files,
      repositoryRoot: checkoutRoot,
      context: BACKGROUND_CONTEXT,
    });
    const declaration = declarations.find((entry) => entry.name === requested.declaration);
    if (declaration === undefined)
      throw new Error(`Workspace '${requested.declaration}' is not declared in this folder.`);
    await assertWorkspaceDeclarationRoot(config.files, checkoutRoot, declaration);
    declarationInstructions = declaration.instructions;
  }
  const marker = await readWorkspaceMarkerAsync(checkoutRoot);
  const { id, root, moved } = await identifyWorkspaceAsync({
    records,
    checkoutRoot,
    marker,
    declaration: requested.declaration,
  });
  const previous = records.find((record) => record.id === id);
  const owner = records.find((record) => record.root === root);
  const record: WorkspaceRecord = {
    ...previous,
    id,
    root,
    ...(requested.kind === undefined ? {} : { kind: requested.kind }),
    ...(requested.declaration === undefined
      ? { name: requested.name?.trim() || previous?.name }
      : {
          name: previous?.name ?? requested.declaration,
          declaration: requested.declaration,
          repositoryId: previous?.repositoryId ?? marker ?? owner?.repositoryId ?? owner?.id ?? id,
        }),
    ...(previous === undefined && declarationInstructions !== undefined
      ? { instructions: declarationInstructions }
      : {}),
    ...(requested.declaration !== undefined || requested.instructions === undefined
      ? {}
      : { instructions: requested.instructions }),
  };
  const siblings =
    moved && previous !== undefined
      ? records
          .filter(
            (sibling) =>
              sibling.root === previous.root &&
              (sibling.repositoryId ?? sibling.id) === (previous.repositoryId ?? previous.id),
          )
          .map((sibling) => ({ ...sibling, root }))
      : [];
  return { record, moved, siblings };
}

/** Host-local prompt additions, never persisted back into session policy or open-session records. */
export function workspaceSessionLaunch(
  launch: HeadlessSessionLaunch,
  workspace: WorkspaceRecord | undefined,
  parentSessionId?: string,
): HeadlessSessionLaunch {
  return parentSessionId === undefined && workspace?.instructions
    ? {
        ...launch,
        appendSystemPrompt: [
          ...(launch.appendSystemPrompt ?? []),
          `Workspace instructions:\n${workspace.instructions}`,
        ],
      }
    : launch;
}

export function decisionBoundaryReviewToken(hostBinding: string, workspaceId: string, revision: number): string {
  const digestBytes = cliHost.hostCrypto.sha256Sync?.(
    new TextEncoder().encode(JSON.stringify([hostBinding, 'decision-boundary', workspaceId, revision])),
  );
  if (!digestBytes) throw new Error('SHA-256 is unavailable.');
  const digest = Base64Url.encode(digestBytes);
  return `"${digest}"`;
}

export function delegationAuthorityReviewToken(
  hostBinding: string,
  coordinatorWorkspaceId: string,
  coordinationRevision: number,
  delegationAuthorityEpoch: number,
  currentNomineeWorkspaceId: string | null,
): string {
  const payload = JSON.stringify([
    hostBinding,
    'delegation-authority',
    coordinatorWorkspaceId,
    coordinationRevision,
    delegationAuthorityEpoch,
    currentNomineeWorkspaceId,
  ]);
  const digestBytes = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(payload));
  if (!digestBytes) throw new Error('SHA-256 is unavailable.');
  const digest = Base64Url.encode(digestBytes);
  return `"${digest}"`;
}

/**
 * Evaluates a coordinator chart's optional single delegation-authority nominee without silently falling back to Home.
 * Returns `undefined` when the workspace has no approved repository coordination chart.
 */
export function buildWorkspaceDelegationAuthoritySummary(input: {
  readonly records: readonly WorkspaceRecord[];
  readonly coordinator: WorkspaceRecord;
  readonly availableWorkspaceIds: ReadonlySet<string>;
  readonly reportingByWorkspace: ReadonlyMap<string, PoWorkspaceReportsTo>;
  readonly hasSeatIncumbent: (workspaceId: string) => boolean;
  readonly hostBinding: string;
}): WorkspaceDelegationAuthorityApi | undefined {
  const { records, coordinator, availableWorkspaceIds, reportingByWorkspace, hasSeatIncumbent, hostBinding } = input;
  const coordination = coordinator.coordination;
  if (coordination === undefined) return undefined;
  const epoch = coordinator.delegationAuthorityEpoch ?? 0;
  const coordinationRevision = coordination.coordinationRevision ?? 1;
  const eligibleWorkspaceIds = [coordinator.id, ...coordination.members].filter((candidateId) => {
    const record = records.find((entry) => entry.id === candidateId);
    if (record === undefined || record.kind === 'session' || record.sandbox !== undefined) return false;
    if (!availableWorkspaceIds.has(candidateId)) return false;
    if (candidateId === coordinator.id) return true;
    const edge = reportingByWorkspace.get(candidateId);
    return edge !== undefined && edge.workspaceId === coordinator.id && edge.suspended !== true;
  });
  const workspaceId = coordination.delegationAuthorityWorkspaceId ?? null;
  let status: WorkspaceDelegationAuthorityApi['status'];
  if (workspaceId === null) {
    status = 'none';
  } else {
    const edge = workspaceId === coordinator.id ? undefined : reportingByWorkspace.get(workspaceId);
    const nomineeRecord = records.find((entry) => entry.id === workspaceId);
    if (edge !== undefined && edge.workspaceId === coordinator.id && edge.suspended === true) {
      status = 'suspended';
    } else if (
      nomineeRecord === undefined ||
      nomineeRecord.kind === 'session' ||
      nomineeRecord.sandbox !== undefined ||
      !availableWorkspaceIds.has(workspaceId) ||
      !hasSeatIncumbent(workspaceId)
    ) {
      status = 'unavailable';
    } else if (workspaceId !== coordinator.id && edge?.workspaceId !== coordinator.id) {
      status = 'suspended';
    } else {
      status = 'active';
    }
  }
  return {
    workspaceId,
    status,
    epoch,
    coordinationRevision,
    eligibleWorkspaceIds,
    reviewToken: delegationAuthorityReviewToken(hostBinding, coordinator.id, coordinationRevision, epoch, workspaceId),
  };
}

/**
 * Derives admitted, caller-visible workspace IDs using the same read authority as
 * `GET /api/workspace-coordination` (workspaces registered on the hub and allowed by an
 * optional scope filter). Fails closed to an empty set when visibility cannot be established.
 */
export function resolveVisibleWorkspaceIds(
  workspaces: readonly { readonly id: string }[] | undefined,
  allowsWorkspace?: (workspaceId: string) => boolean,
): Set<string> {
  const visible = new Set<string>();
  if (workspaces === undefined) return visible;
  for (const workspace of workspaces) {
    if (allowsWorkspace !== undefined && !allowsWorkspace(workspace.id)) continue;
    visible.add(workspace.id);
  }
  return visible;
}
