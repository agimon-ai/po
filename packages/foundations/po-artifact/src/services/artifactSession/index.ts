import { PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessActivity,
  PoHeadlessExecutionContext,
  PoHeadlessHook,
  PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  BACKGROUND_CONTEXT,
  PO_PERSONAL_SPACE,
  poSpaceCallerOf,
  type PoFileAccess,
  type PoSpaceCaller,
  type PoSpaceInfo,
  type PoSpaceService,
} from '@agimon-ai/po-core/platform';
import {
  PO_AUDIT_TRAIL_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import { ARTIFACT_SCAN_DEBOUNCE_MS, HOST_ARTIFACT_PREFIX, TEMP_TRIM_INTERVAL_MS } from '../../constants/artifacts';
import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { artifactsChannelType, type ArtifactSnapshot } from '../../types/artifacts';
import { createArtifactAdmin } from '../artifactAdmin';
import { createArtifactAdminNamespace } from '../artifactAdmin/namespace';
import {
  type ArtifactFilesCapability,
  ARTIFACTS_CHANGE_OUTSIDE_SESSION,
  artifactRoot,
  ensureArtifactRoot,
  invalidateArtifactListCache,
  listArtifacts,
  trimTemporaryFiles,
} from '../artifactFiles';
import { discoverArtifacts, type ArtifactInvocation } from '../artifactFiles/discovery';
import { createArtifactActions } from '../artifactNamespace';
import { createArtifactStorage } from '../artifacts';
import type { ArtifactStorage } from '../artifacts/type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/** The session's folder plus, when po-space is bound, the spaces a file can move to. */
export async function listSessionArtifacts(
  path: Path.Path,
  root: string,
  storage?: Pick<ArtifactStorage, 'workflowVisible' | 'workflowPolicyRevision' | 'fs'>,
  signal?: AbortSignal,
  space?: PoSpaceService,
  caller: PoSpaceCaller = {},
): Promise<ArtifactSnapshot> {
  // Explicit session refreshes (after tool completions or notifyChanged) rescan disk and refresh the list cache.
  invalidateArtifactListCache(path, root);
  const [session, spaces] = await Promise.all([
    listArtifacts(path, root, storage?.workflowVisible, signal, storage?.fs, {
      followFileSymlinks: true,
      ...(storage?.workflowPolicyRevision ? { workflowPolicyRevision: storage.workflowPolicyRevision } : {}),
    }),
    // A failed space listing never clears the session's own items; it only hides the move.
    space?.spaces(caller, signal ?? new AbortController().signal).catch(() => undefined),
  ]);
  return spaces ? { ...session, spaces } : session;
}

/** The folders of every space this session may use, for the prompt and paired-client access. */
async function spaceFolders(
  path: Path.Path,
  invocation: ArtifactInvocation | undefined,
  fs: ArtifactFilesCapability | undefined,
  space: PoSpaceService | undefined,
  caller: PoSpaceCaller,
  signal: AbortSignal,
) {
  if (!space) return [];
  const spaces: readonly PoSpaceInfo[] = await space.spaces(caller, signal).catch(() => []);
  const folders = await discoverArtifacts(invocation, spaces, signal, async (info, childSignal) => {
    const location = await space.resolve(caller, info.id, childSignal).catch(() => undefined);
    childSignal.throwIfAborted();
    return location && (await prepareArtifactRoot(path, location.root, fs)) ? [{ ...info, root: location.root }] : [];
  });
  return folders.flat();
}

/**
 * Creates the session artifact folder. Resolves false when the host has no artifact folder
 * (the edge build rejects with a 404 without a file system); Node never rejects with that status here.
 */
async function prepareArtifactRoot(path: Path.Path, root: string, fs?: ArtifactFilesCapability): Promise<boolean> {
  try {
    await ensureArtifactRoot(path, root, fs);
    return true;
  } catch (error) {
    if (error instanceof ArtifactAccessError && error.status === 404) return false;
    throw error;
  }
}

const HELP_MODE = PO_HELP_WHEN.state['mode'];

/** What one session's artifact runtime reads from the level it runs at. */
export interface ArtifactSessionInput {
  readonly invocation?: ArtifactInvocation;
  readonly host: Pick<PoServerHostService, 'context'>;
  readonly agent: PoHeadlessHostService | undefined;
  /** Paired-client access to the folders the agent saves into, when the host lends it. */
  readonly fileAccess?: PoFileAccess | undefined;
}

/** The scope the session follows for locale, po-space, po-codemode and po-fs. */
export type ArtifactSessionScope = Pick<PoServerScopeService, 'follow' | 'resolve'>;

const READ_ONLY_TOOLS: readonly unknown[] = ['read', 'grep', 'find', 'ls', 'discover', 'load_skill'];

export function createArtifactSession(path: Path.Path, input: ArtifactSessionInput, storage?: ArtifactStorage) {
  const { host, agent, invocation } = input;
  const environment = Object.freeze({ ...host.context.environment });
  const artifactStorage = storage ?? createArtifactStorage(path, environment);
  // Fixed when the session was created; a child carries its parent's.
  const caller = poSpaceCallerOf(host.context.startedBy);
  let active:
    | {
        context: PoHeadlessExecutionContext;
        root: string;
        view?: { scan: AbortController; pending?: Promise<void>; rerun?: boolean; stopChanges: () => void };
        stopDemand?: () => void;
        closeAccess?: () => void;
        closeSpaceAccess?: () => void;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let lastTrim: number | undefined;
  let trim: AbortController | undefined;
  let localeScope: ArtifactSessionScope | undefined;
  const resolveHomeDirectory = () =>
    environment.HOME ??
    agent?.context?.configHomeDirectory ??
    host.context.homeDirectory ??
    localeScope?.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory;
  const translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    localeScope
      ?.resolve(PO_LANG_CONTRACT)
      ?.t(localeScope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ?? formatMessage(fallback, vars);
  const actions = createArtifactActions(agent, {
    translate,
    get sessionId() {
      return agent?.context?.sessionId ?? active?.context.sessionId ?? '';
    },
    get root() {
      return artifactRoot(path, this.sessionId, environment, resolveHomeDirectory());
    },
    storage: artifactStorage,
    caller,
    auditTrail: () => localeScope?.resolve(PO_AUDIT_TRAIL_CONTRACT),
    assertAvailable() {
      if (closed || !agent) throw new Error('Artifact session is closed or unavailable.');
    },
  });
  // Each frame also wakes visible temporary and linked views. Keep only the channel's copy.
  const refresh = (): Promise<void> => {
    const runtime = active;
    const view = runtime?.view;
    if (!runtime || !view || closed) return Promise.resolve();
    if (view.pending) {
      view.rerun = true;
      return view.pending;
    }
    const signal = view.scan.signal;
    view.pending = (async () => {
      const snapshot = {
        ...(await listSessionArtifacts(path, runtime.root, artifactStorage, signal, actions.space(), caller)),
        ...(environment.PO_SESSION_TEMP_DIR ? { temporaryRoot: environment.PO_SESSION_TEMP_DIR } : {}),
      };
      if (closed || active !== runtime || signal.aborted) return;
      host.context.directEvents?.publish(artifactsChannelType, runtime.context.sessionId, snapshot, { retain: false });
    })()
      .catch((error: unknown) => {
        // Cancellation deliberately leaves the last snapshot alone.
        if (!signal.aborted)
          host.context.onNotice(`Artifact refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        view.pending = undefined;
        if (view.rerun && !closed && active === runtime && runtime.view === view) {
          view.rerun = false;
          void refresh();
        }
      });
    return view.pending;
  };
  // A fixed window rather than a sliding one, so a long run of tool calls still rescans every second.
  const scheduleScan = (): void => {
    if (!active?.view || closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, ARTIFACT_SCAN_DEBOUNCE_MS);
  };
  const endView = (): void => {
    if (!active?.view) return;
    const { view, root } = active;
    active.view = undefined;
    view.stopChanges();
    view.scan.abort();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    invalidateArtifactListCache(path, root);
  };
  const stop = (): void => {
    endView();
    active?.stopDemand?.();
    active?.closeAccess?.();
    active?.closeSpaceAccess?.();
    active = undefined;
  };
  const activity: PoHeadlessActivity = {
    name: 'artifacts',
    async start(context) {
      if (closed) throw new Error('Artifact session is closed.');
      stop();
      const root = artifactRoot(path, context.sessionId, environment, resolveHomeDirectory());
      if (!(await prepareArtifactRoot(path, root, artifactStorage.fs))) return stop;
      const fileAccess = input.fileAccess;
      const ready =
        fileAccess === undefined
          ? []
          : await spaceFolders(
              path,
              invocation,
              artifactStorage.fs,
              actions.space(),
              caller,
              new AbortController().signal,
            );
      if (closed) throw new Error('Artifact session is closed.');
      const spaceAccess = fileAccess === undefined ? [] : ready.map((folder) => fileAccess.register(folder.root));
      active = {
        context,
        root,
        ...(fileAccess === undefined ? {} : { closeAccess: fileAccess.register(root) }),
        closeSpaceAccess: () => {
          for (const close of spaceAccess) close();
        },
      };
      // The list and badge are channel consumers. Background agent sessions need neither a scan nor a timer.
      const runtime = active;
      if (host.context.directEvents) {
        runtime.stopDemand = artifactStorage.listDemand?.follow(context.sessionId, (viewed) => {
          if (active !== runtime || closed) return;
          if (!viewed) return endView();
          runtime.view = {
            scan: new AbortController(),
            stopChanges: artifactStorage.onChanged(context.sessionId, scheduleScan),
          };
          void refresh();
        });
      }
      return stop;
    },
  };
  const beforeAgentStart: PoHeadlessHook = {
    event: 'before_agent_start',
    async handle(event, context) {
      const root = artifactRoot(path, context.sessionId, environment, resolveHomeDirectory());
      const systemPrompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
      if (!(await prepareArtifactRoot(path, root, artifactStorage.fs))) return { systemPrompt };
      const declaration = `Session artifact folder: ${root}`;
      // Each declaration has its own guard, so an existing session line never hides the space lines.
      let next = systemPrompt;
      if (!next.includes(declaration))
        next = `${next}\n\n${declaration}\nSave user-designated artifacts and important deliverable documents in this folder, using descriptive filenames. Keep ordinary repository source edits in their existing locations. Do not move existing documents or overwrite artifacts without the user's intent. This folder belongs only to the current session. When a message names \`@artifact:<path>\`, it means the file at <path> inside this folder.`;
      const ready = await spaceFolders(
        path,
        invocation,
        artifactStorage.fs,
        actions.space(),
        caller,
        new AbortController().signal,
      );
      const spaceDeclaration = ready
        .map((folder) => `- ${folder.label} (\`@space:${folder.id}/<path>\`): ${folder.root}`)
        .join('\n');
      if (ready.length > 0 && !next.includes(spaceDeclaration))
        next = `${next}\n\nSpace folders:\n${spaceDeclaration}\nSpaces keep files beyond one session and hold only files the person chose to move there. When a message names \`@space:<id>/<path>\`, it means the file at <path> inside that space's folder; \`@artifact:${HOST_ARTIFACT_PREFIX}<path>\` is the same as \`@space:${PO_PERSONAL_SPACE}/<path>\`. You may read and edit these files when the task needs it; an edit changes the file everywhere the space is used. Move a session artifact into a space only when the person asks.`;
      return { systemPrompt: next === systemPrompt ? systemPrompt : next.trim() };
    },
  };
  // Choosing where new sessions keep artifacts is a Help task, so artifactAdmin exists only while Help mode is on.
  const bindAdmin = (scope: ArtifactSessionScope): (() => void) => {
    localeScope = scope;
    const releaseLocale = () => {
      if (localeScope === scope) localeScope = undefined;
    };
    if (!ARTIFACTS_CHANGE_OUTSIDE_SESSION) return releaseLocale;
    const stopFs = scope.follow(PO_FS_CONTRACT, (fs) =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const execution = agent?.context;
        if (!agent || !execution) return undefined;
        const helpActive = (selection: { state?: Record<string, readonly string[] | undefined> }): boolean =>
          selection.state?.['mode']?.includes(HELP_MODE) === true;
        const lifetime = new AbortController();
        const admin = createArtifactAdmin(path, {
          fs,
          context: BACKGROUND_CONTEXT,
          workspaceRoot: execution.sessionContext?.workspaceRoot ?? execution.repoRoot,
          workspaceConfig: () => scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
          homeDirectory: (() => {
            const home =
              environment.HOME ??
              execution.configHomeDirectory ??
              host.context.homeDirectory ??
              scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory;
            if (!home) throw new Error('Home directory is required for artifactAdmin.');
            return home;
          })(),
        });
        // Registered once; the registry turns it on only while Help mode matches and revokes bound members on OFF.
        const registration = codemode.register('@agimon-ai/po-artifact', {
          ...createArtifactAdminNamespace({
            sessionId: execution.sessionId,
            translate,
            admin,
            assertAvailable: () => {
              lifetime.signal.throwIfAborted();
              if (closed) throw new Error('Artifact session is closed.');
              agent.assertActive('@agimon-ai/po-artifact');
              if (!agent.context || !helpActive(agent.context.selection))
                throw new Error('artifactAdmin needs Help mode.');
            },
          }),
          when: PO_HELP_WHEN,
          access: { caller: 'main', effect: 'write', members: { settings: { effect: 'read' } } },
        });
        return () => {
          lifetime.abort();
          registration.dispose();
        };
      }),
    );
    return () => {
      stopFs();
      releaseLocale();
    };
  };
  // Selecting or removing po-space shows or hides the move in the open list.
  // ponytail: paired-client access to space folders follows only at the next activity start.
  const unsubscribeSpace = actions.restriction.subscribe(() => {
    if (active?.view) void refresh();
  });
  const toolExecutionEnd: PoHeadlessHook = {
    event: 'tool_execution_end',
    handle(event, context) {
      if (active?.context.sessionId !== context.sessionId || !active.view) return;
      // Unknown tools (including shell and code mode) may write arbitrary files.
      if (READ_ONLY_TOOLS.includes(event.toolName)) return;
      scheduleScan();
    },
  };
  // Bounds the temp tree a long session keeps adding to; a session that never settles adds nothing new to trim.
  const agentSettled: PoHeadlessHook = {
    event: 'agent_settled',
    handle(_event, context) {
      const temporaryRoot = environment.PO_SESSION_TEMP_DIR;
      const now = Date.now();
      if (closed || !temporaryRoot || trim) return;
      if (lastTrim !== undefined && now - lastTrim < TEMP_TRIM_INTERVAL_MS) return;
      lastTrim = now;
      const attempt = new AbortController();
      trim = attempt;
      void trimTemporaryFiles(path, temporaryRoot, context.sessionId, {
        now,
        signal: attempt.signal,
        fs: storage?.fs,
      })
        // An open temporary-files view only refetches on a push.
        .then((removed) => (removed > 0 && active?.view && !closed ? refresh() : undefined))
        .catch((error: unknown) => {
          if (!attempt.signal.aborted)
            host.context.onNotice(
              `Temporary file cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        })
        .finally(() => {
          if (trim === attempt) trim = undefined;
        });
    },
  };
  /** Follows what the session reads from `scope`; the returned stop withdraws every follow. */
  const bind = (scope: ArtifactSessionScope): (() => void) => {
    const stopActions = actions.bind(scope);
    const stopAdmin = bindAdmin(scope);
    return () => {
      stopAdmin();
      stopActions();
    };
  };
  return {
    tool: actions.tool,
    restriction: actions.restriction,
    space: actions.space,
    bind,
    activity,
    activities: [activity],
    beforeAgentStart,
    toolExecutionEnd,
    agentSettled,
    onDispose: () => {
      closed = true;
      unsubscribeSpace();
      // Not in stop(): that runs on every activity restart, and trimming is not tied to an activity.
      trim?.abort();
      stop();
      return Promise.resolve();
    },
  };
}
