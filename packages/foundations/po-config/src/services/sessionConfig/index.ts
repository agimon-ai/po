import { PO_CONFIG_ENTRY_TYPE, PO_CONFIG_TRANSITION_ENTRY_TYPE } from '@agimon-ai/po-core/contextProjection';
import { readPoSessionEnvironment } from '@agimon-ai/po-core/extensionRunnerHost';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import type {
  PoConfigSelection as ConfigSelection,
  DeepReadonly,
  PoConfigContext,
  PoConfigPendingSelection,
  PoConfigTransitionRecord,
  PoConfigTransitionStrategy,
  HarnessState,
  IPoConfigService,
} from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { createHostConfigService, createWorkspaceConfigService, readPoConfig } from '../config';
import { loadHarnessStateAsync } from '../harnessStore';
import { PoConfigService } from '../poConfigService';
import { applySessionConfigOverrides, readSessionConfigOverrides } from '../sessionConfigLayer';
import type { ConfigEngine } from '../workspaceEngine';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export { PO_CONFIG_ENTRY_TYPE, PO_CONFIG_TRANSITION_ENTRY_TYPE } from '@agimon-ai/po-core/contextProjection';

export type PoConfigSelection = ConfigSelection;

type PoConfigTransitionEntry = PoConfigTransitionRecord;

function isSelection(value: unknown): value is PoConfigSelection {
  if (typeof value !== 'object' || value === null) return false;
  const selection = value as Partial<PoConfigSelection>;
  return (
    selection.version === 1 &&
    typeof selection.preset === 'string' &&
    Array.isArray(selection.domains) &&
    selection.domains.every((domain) => typeof domain === 'string') &&
    (selection.profile === undefined || typeof selection.profile === 'string') &&
    (selection.compositionFingerprint === undefined || typeof selection.compositionFingerprint === 'string')
  );
}

function branchSelection(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
): PoConfigSelection | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === 'custom' && entry.customType === PO_CONFIG_ENTRY_TYPE && isSelection(entry.data)) {
      return entry.data;
    }
  }
  return undefined;
}

function isTransitionStrategy(value: unknown): value is PoConfigTransitionStrategy {
  return value === 'pi-reload' || value === 'process-relaunch';
}

function isTransition(value: unknown): value is PoConfigTransitionEntry {
  if (typeof value !== 'object' || value === null) return false;
  const transition = value as Partial<PoConfigTransitionEntry>;
  return (
    transition.version === 1 &&
    typeof transition.operationId === 'string' &&
    isSelection(transition.active) &&
    isSelection(transition.target) &&
    isTransitionStrategy(transition.strategy) &&
    (transition.phase === 'pending' ||
      transition.phase === 'applied' ||
      transition.phase === 'aborted' ||
      transition.phase === 'superseded')
  );
}

function branchTransition(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
): PoConfigTransitionEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === 'custom' && entry.customType === PO_CONFIG_TRANSITION_ENTRY_TYPE && isTransition(entry.data)) {
      return entry.data;
    }
  }
  return undefined;
}

function sameSelection(left: PoConfigSelection, state: HarnessState): boolean {
  return (
    left.preset === state.preset &&
    left.profile === state.profile &&
    (left.compositionFingerprint === undefined || left.compositionFingerprint === state.compositionFingerprint) &&
    left.domains.length === state.domains.length &&
    left.domains.every((domain, index) => domain === state.domains[index])
  );
}

function isActiveTransitionTarget(target: PoConfigSelection, state: HarnessState): boolean {
  return (
    target.compositionFingerprint !== undefined &&
    target.compositionFingerprint === state.compositionFingerprint &&
    sameSelection(target, state)
  );
}

function pendingFromTransition(transition: PoConfigTransitionEntry): PoConfigPendingSelection | undefined {
  if (transition.phase !== 'pending') return undefined;
  return { ...transition, phase: 'pending' };
}

function pendingFromLegacySelection(
  selection: PoConfigSelection,
  bootstrap: HarnessState,
): PoConfigPendingSelection | undefined {
  if (sameSelection(selection, bootstrap)) return undefined;
  const active: PoConfigSelection = {
    version: 1,
    preset: bootstrap.preset,
    domains: [...bootstrap.domains],
    profile: bootstrap.profile,
    compositionFingerprint: bootstrap.compositionFingerprint,
  };
  return {
    version: 1,
    operationId: 'legacy-config-selection',
    active,
    target: selection,
    strategy: 'process-relaunch',
    phase: 'pending',
  };
}

function deepFreeze<TValue>(value: TValue): DeepReadonly<TValue> {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value as DeepReadonly<TValue>;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value) as DeepReadonly<TValue>;
}

export function readPoConfigSelection(ctx: Pick<ExtensionContext, 'sessionManager'>): PoConfigSelection | undefined {
  return branchSelection(ctx.sessionManager.getBranch());
}

function resolveBranchState(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
  bootstrap: HarnessState,
): {
  harness: HarnessState;
  pendingSelection: PoConfigPendingSelection | undefined;
  requiresRelaunch: boolean;
  root: string | undefined;
} {
  const selection = branchSelection(entries);
  const transition = branchTransition(entries);
  const transitionPending = transition ? pendingFromTransition(transition) : undefined;
  const pendingSelection = transition
    ? transitionPending
    : selection
      ? pendingFromLegacySelection(selection, bootstrap)
      : undefined;
  return {
    harness: bootstrap,
    pendingSelection,
    requiresRelaunch:
      pendingSelection !== undefined &&
      (transitionPending === undefined || !isActiveTransitionTarget(pendingSelection.target, bootstrap)),
    root: bootstrap.root,
  };
}

/** Reads the settings through the host's FileSystem, so it runs wherever the session does. */
export async function createPoConfigContextAsync(
  ctx: Pick<ExtensionContext, 'cwd' | 'sessionManager'>,
  fs: FileSystem,
  context: IoContext = BACKGROUND_CONTEXT,
  options: { environment?: Readonly<Record<string, string | undefined>>; homeDirectory?: string } = {},
  path: ConfigPath,
): Promise<PoConfigContext> {
  const bootstrap = (
    await loadHarnessStateAsync(
      fs,
      options.environment ?? readPoSessionEnvironment(ctx.sessionManager.getSessionId()),
      context,
      undefined,
      path,
    )
  ).state;
  const { harness, pendingSelection, requiresRelaunch, root } = resolveBranchState(
    ctx.sessionManager.getBranch(),
    bootstrap,
  );
  const settings = await readPoConfig(fs, root ?? ctx.cwd, context, { ...options, path });
  return deepFreeze({ settings, harness, pendingSelection, requiresRelaunch });
}

/** Initializes from this native session's branch, awaiting durable transition acknowledgement. */
export async function createNativePoConfigContext(
  execution: PoHeadlessExecutionContext,
  fs: FileSystem,
  context: IoContext = BACKGROUND_CONTEXT,
  path: ConfigPath,
  engine?: ConfigEngine,
): Promise<PoConfigContext> {
  // Through the host FileSystem and this session's admitted environment, so it runs on the edge too.
  const bootstrap = (await loadHarnessStateAsync(fs, execution.environment ?? {}, context, undefined, path)).state;
  const branch: { type: string; customType: string; data: unknown }[] = [];
  for (const customType of [PO_CONFIG_ENTRY_TYPE, PO_CONFIG_TRANSITION_ENTRY_TYPE]) {
    // Bump schemaId whenever these pure acceptance semantics change.
    const accepts = customType === PO_CONFIG_ENTRY_TYPE ? isSelection : isTransition;
    const snapshot = await execution.session.customSnapshot?.(customType, {
      schemaId: `${customType}:valid:v1`,
      accepts,
    });
    if (snapshot?.available && snapshot.entry && accepts(snapshot.entry.data)) {
      branch.push({ type: 'custom', customType, data: snapshot.entry.data });
    }
  }
  const transition = branchTransition(branch);
  if (transition?.phase === 'pending' && isActiveTransitionTarget(transition.target, bootstrap)) {
    const data = { ...transition, phase: 'applied' as const };
    await execution.session.appendCustomEntry(PO_CONFIG_TRANSITION_ENTRY_TYPE, data);
    branch.push({ type: 'custom', customType: PO_CONFIG_TRANSITION_ENTRY_TYPE, data });
  }
  const { harness, pendingSelection, requiresRelaunch, root } = resolveBranchState(branch, bootstrap);
  // The session's own overrides go on top of the file layers, and ride along so a refresh reapplies them.
  const sessionOverrides = await readSessionConfigOverrides(execution.session);
  const settings = applySessionConfigOverrides(
    await readAdmittedPoConfig(fs, execution, root, context, path, engine),
    sessionOverrides,
  );
  return deepFreeze({
    settings,
    harness,
    pendingSelection,
    requiresRelaunch,
    ...(sessionOverrides.entries.length > 0 ? { sessionOverrides } : {}),
  });
}

type AdmittedConfigLocator = Pick<
  PoHeadlessExecutionContext,
  'cwd' | 'configRoot' | 'configHomeDirectory' | 'configEnvironment' | 'environment'
>;

function admittedEnvironment(locator: AdmittedConfigLocator) {
  // The admitted locator wins over the profile environment: an admitted `{}` means no `PO_HOME`, not the profile's.
  return locator.configEnvironment
    ? {
        ...locator.environment,
        PO_HOME: locator.configEnvironment.PO_HOME,
        PO_ENVIRONMENT: locator.configEnvironment.PO_ENVIRONMENT,
      }
    : locator.environment;
}

/** Bind lazy editor views at admission, not from a plugin's runtime filesystem. */
export function createAdmittedConfigSources(
  fs: FileSystem,
  locator: AdmittedConfigLocator & { repoRoot: string },
  homeDirectory: string,
  path: ConfigPath,
) {
  const options = {
    fs,
    environment: admittedEnvironment(locator) ?? {},
    homeDirectory: locator.configHomeDirectory ?? homeDirectory,
  };
  return {
    host: createHostConfigService({ ...options, path }),
    workspace: createWorkspaceConfigService({
      path,
      ...options,
      workspaceRoot: locator.configRoot ?? locator.repoRoot,
    }),
  };
}

/** Reads one session's settings from its harness root and admitted home, so siblings never share a locator. */
export function readAdmittedPoConfig(
  fs: FileSystem,
  locator: AdmittedConfigLocator,
  harnessRoot: string | undefined,
  context: IoContext = BACKGROUND_CONTEXT,
  path: ConfigPath,
  engine?: ConfigEngine,
) {
  return readPoConfig(
    fs,
    harnessRoot ?? locator.configRoot ?? locator.cwd,
    context,
    {
      path,
      environment: admittedEnvironment(locator),
      homeDirectory: locator.configHomeDirectory ?? locator.environment?.HOME,
    },
    engine,
  );
}

/**
 * Publishes freshly read settings over a binding that is still current, with the snapshot's session overrides
 * reapplied on top. A failed read, such as a malformed edit, rejects before anything is replaced, so the last good
 * snapshot stays and the caller reports the error.
 */
export async function refreshPoConfigSettings(
  service: IPoConfigService,
  read: () => Promise<PoConfigContext['settings']>,
  isCurrent: () => boolean,
): Promise<boolean> {
  const read_ = await read();
  if (!isCurrent()) return false;
  const snapshot = service.getSnapshot();
  // Session overrides stay on top of whatever the files now say.
  const settings = snapshot.sessionOverrides ? applySessionConfigOverrides(read_, snapshot.sessionOverrides) : read_;
  replacePoConfigContext(service, { ...snapshot, settings });
  return true;
}

export function appendPoConfigSelection(pi: Pick<ExtensionAPI, 'appendEntry'>, selection: PoConfigSelection): void {
  pi.appendEntry(PO_CONFIG_ENTRY_TYPE, selection);
}

/** Journals the live selection. */
export function persistHarnessSelection(
  pi: Pick<ExtensionAPI, 'appendEntry'>,
  state: {
    readonly preset: string;
    readonly domains: readonly string[];
    readonly profile?: string;
    readonly compositionFingerprint?: string;
  },
): void {
  appendPoConfigSelection(pi, {
    version: 1,
    preset: state.preset,
    domains: state.domains,
    profile: state.profile,
    compositionFingerprint: state.compositionFingerprint,
  });
}

export function appendPoConfigTransition(
  pi: Pick<ExtensionAPI, 'appendEntry'>,
  transition: PoConfigTransitionRecord,
): void {
  pi.appendEntry(PO_CONFIG_TRANSITION_ENTRY_TYPE, transition);
}

export function supersedePoConfigTransition(
  pi: Pick<ExtensionAPI, 'appendEntry'>,
  transition: PoConfigPendingSelection,
): void {
  pi.appendEntry(PO_CONFIG_TRANSITION_ENTRY_TYPE, { ...transition, phase: 'superseded' });
}

/** Acknowledges the latest pending transition from a fresh session that owns its exact target composition. */
export function acknowledgePoConfigTransition(
  pi: Pick<ExtensionAPI, 'appendEntry'>,
  ctx: Pick<ExtensionContext, 'sessionManager'>,
  harness: HarnessState,
): boolean {
  const transition = branchTransition(ctx.sessionManager.getBranch());
  if (!transition || transition.phase !== 'pending' || !isActiveTransitionTarget(transition.target, harness)) {
    return false;
  }
  appendPoConfigTransition(pi, { ...transition, phase: 'applied' });
  return true;
}

export function readPoConfigPendingSelection(
  ctx: Pick<ExtensionContext, 'sessionManager'>,
  bootstrap: HarnessState,
): PoConfigPendingSelection | undefined {
  const transition = branchTransition(ctx.sessionManager.getBranch());
  const transitionPending = transition ? pendingFromTransition(transition) : undefined;
  if (transition) return transitionPending;
  const selection = branchSelection(ctx.sessionManager.getBranch());
  return selection ? pendingFromLegacySelection(selection, bootstrap) : undefined;
}

/** Builds the session config service the root binds as `PO_CONFIG_CONTRACT`. */
export function createPoConfigService(
  context: PoConfigContext,
  generation = `po-config:${crypto.randomUUID()}`,
): IPoConfigService {
  return new PoConfigService(deepFreeze(context) as PoConfigContext, generation);
}

/** Precomputes an immutable context before a transaction reaches publication. */
export function freezePoConfigContext(context: PoConfigContext): PoConfigContext {
  return deepFreeze(context);
}

/** Replaces a live binding with a deeply frozen context after publication. */
export function replacePoConfigContext(service: IPoConfigService, context: PoConfigContext): PoConfigContext {
  const next = deepFreeze(context);
  return service.replaceSnapshot(next as PoConfigContext);
}
