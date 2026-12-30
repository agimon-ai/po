import type {
  WebTemplateRail,
  WebTemplateRailActions,
  WebTemplateRailSession,
  WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/web';

/**
 * The rail a template receives, built for a test or story.
 *
 * Two workspaces with sessions that exercise the card's branches (a branch
 * with a dirty star, a profile avatar, a nested child, workflow sessions in
 * each state, a pending setup), plus
 * actions that record what the template asked for. Override any part.
 */

export interface RecordedRailAction {
  action: keyof WebTemplateRailActions;
  args: readonly unknown[];
}

export interface TemplateRailFixture {
  rail: WebTemplateRail;
  /** Every action the template called, in order. */
  readonly actions: readonly RecordedRailAction[];
}

export interface TemplateRailOptions {
  workspaces?: readonly WebTemplateRailWorkspace[];
  addWorkspace?: WebTemplateRail['addWorkspace'];
  homeActive?: boolean;
  actions?: Partial<WebTemplateRailActions>;
}

/** A tiny transparent PNG, so avatar markup renders an image without a network request. */
const AVATAR_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function railSession(overrides: Partial<WebTemplateRailSession> & { id: string }): WebTemplateRailSession {
  return {
    name: overrides.id,
    ordinal: 1,
    active: false,
    nested: false,
    status: 'idle · done 2m ago',
    awaitingInput: false,
    restarting: false,
    pendingSetups: [],
    ...overrides,
  };
}

export function defaultRailWorkspaces(): WebTemplateRailWorkspace[] {
  return [
    {
      id: 'po',
      name: 'po',
      root: '/work/dev/workspace/po',
      available: true,
      legacy: false,
      sessions: [
        railSession({
          id: 'rail',
          name: 'rail redesign',
          ordinal: 1,
          active: true,
          status: 'running · 3m',
          git: { branch: 'main', dirty: true },
          profile: { name: 'ponytail', label: 'Ponytail', initials: 'PO', avatarUrl: AVATAR_URL },
        }),
        railSession({
          id: 'rail-worktree',
          name: 'worktree child',
          ordinal: 2,
          nested: true,
          provenance: 'worktree',
          git: { branch: 'feature/rail', dirty: false },
          profile: { name: 'reviewer', label: 'Reviewer', initials: 'RE' },
          pendingSetups: [
            {
              id: 'setup',
              name: 'docs worktree',
              status: 'automatic worktree setup failed',
              failed: true,
              recovery: 'Resolve the Git setup, then retry the authenticated conversation.',
            },
          ],
        }),
        railSession({
          id: 'rail-workflow',
          name: 'release-hardening',
          ordinal: 3,
          nested: true,
          provenance: 'workflow-session',
          status: 'workflow · build › edit token.ts · 4m',
        }),
        railSession({
          id: 'rail-workflow-failed',
          name: 'nightly',
          ordinal: 4,
          nested: true,
          provenance: 'workflow-session',
          status: 'workflow failed · test',
          awaitingInput: true,
        }),
        railSession({
          id: 'rail-workflow-done',
          name: 'hotfix',
          ordinal: 5,
          nested: true,
          provenance: 'workflow-session',
          status: 'idle',
        }),
      ],
    },
    {
      id: 'notes',
      name: 'Notes',
      root: '/work/dev/.po/workspace/Notes',
      available: true,
      legacy: false,
      sessions: [],
    },
  ];
}

/** The dashboard-state key the templates keep unfolded workflow rows under; stories preset it. */
export const WORKFLOW_STEPS_EXPANDED_KEY = 'rail/workflow-steps-expanded';

/**
 * A session with two workflows and a sub session: one waits on the person, one has a job with two spawned
 * jobs. A finished one is not listed. A second session has one running workflow, and a third has none.
 */
export function workflowStepRailWorkspaces(): WebTemplateRailWorkspace[] {
  const minutesAgo = (minutes: number): number => Date.now() - minutes * 60_000;
  const step = (
    id: string,
    parentId: string,
    workflowStep: NonNullable<WebTemplateRailSession['workflowStep']>,
    overrides: Partial<WebTemplateRailSession> = {},
  ) =>
    railSession({
      id,
      parentId,
      nested: true,
      provenance: 'workflow',
      ordinal: 0,
      name: `${workflowStep.step} · ${workflowStep.job} · ${workflowStep.workflow}`,
      workflowStep,
      ...overrides,
    });
  const running = (minutes: number): Partial<WebTemplateRailSession> => ({
    status: `running · ${minutes}m`,
    running: true,
    clock: { label: 'running', since: minutesAgo(minutes) },
  });
  const social = { runId: 'run-social', workflow: 'Social posts' };
  return [
    {
      id: 'po',
      name: 'po',
      root: '/work/dev/workspace/po',
      available: true,
      legacy: false,
      sessions: [
        railSession({
          id: 'nell',
          name: 'Nell Fraser',
          ordinal: 1,
          active: true,
          assistant: true,
          identity: { name: 'Nell Fraser', role: 'Editorial', initials: 'NF' },
          status: 'idle · done 2m ago',
          git: { branch: 'main', dirty: true },
          profile: { name: 'nell', label: 'Nell Fraser', initials: 'NF' },
        }),
        step(
          'blog-review',
          'nell',
          { runId: 'run-blog', workflow: 'Blog post', job: 'review', step: 'Review draft' },
          { status: 'waiting for you', awaitingInput: true, waitingCount: 1 },
        ),
        step('social-write', 'nell', { ...social, job: 'write', step: 'Write posts' }, running(3)),
        step(
          'social-images',
          'nell',
          { ...social, job: 'Create images', step: 'work', parentJob: 'write' },
          running(2),
        ),
        step(
          'social-captions',
          'nell',
          { ...social, job: 'Check captions', step: 'work', parentJob: 'write' },
          running(1),
        ),
        railSession({
          id: 'weekly',
          name: 'Weekly report',
          ordinal: 2,
          nested: true,
          parentId: 'nell',
          provenance: 'workflow-session',
          status: 'idle · done 1h ago',
        }),
        railSession({
          id: 'links',
          name: 'Fix broken links',
          ordinal: 3,
          nested: true,
          parentId: 'nell',
          provenance: 'worktree',
          status: 'idle',
        }),
        railSession({ id: 'rail', name: 'Rail redesign', ordinal: 4, status: 'idle · done 2m ago' }),
        step(
          'rail-build',
          'rail',
          { runId: 'run-build', workflow: 'Release', job: 'build', step: 'Build' },
          running(4),
        ),
        railSession({
          id: 'rail-audit',
          name: 'Audit',
          ordinal: 5,
          nested: true,
          parentId: 'rail',
          provenance: 'workflow-session',
          status: 'idle · done 3h ago',
        }),
        railSession({ id: 'docs', name: 'Docs pass', ordinal: 6, status: 'idle · done 1h ago' }),
      ],
    },
  ];
}
export function templateRailStub(options: TemplateRailOptions = {}): TemplateRailFixture {
  const actions: RecordedRailAction[] = [];
  const record =
    <Name extends keyof WebTemplateRailActions>(action: Name, result?: unknown) =>
    (...args: unknown[]) => {
      actions.push({ action, args });
      return result;
    };
  const recorded: WebTemplateRailActions = {
    openSession: record('openSession'),
    renameSession: record('renameSession'),
    setSessionGroups: record(
      'setSessionGroups',
      Promise.resolve(undefined),
    ) as WebTemplateRailActions['setSessionGroups'],
    renameGroup: record('renameGroup', Promise.resolve(undefined)) as WebTemplateRailActions['renameGroup'],
    deleteGroup: record('deleteGroup', Promise.resolve(undefined)) as WebTemplateRailActions['deleteGroup'],
    restartSession: record('restartSession'),
    removeSession: record('removeSession', Promise.resolve(undefined)) as WebTemplateRailActions['removeSession'],
    resumeSession: record('resumeSession'),
    createSession: record('createSession'),
    createGeneralSession: record('createGeneralSession'),
    resumeInWorkspace: record('resumeInWorkspace'),
    openWorkspaceSettings: record('openWorkspaceSettings'),
    deleteWorkspace: record('deleteWorkspace', Promise.resolve(undefined)) as WebTemplateRailActions['deleteWorkspace'],
    openAddWorkspace: record('openAddWorkspace'),
    closeAddWorkspace: record('closeAddWorkspace'),
    addWorkspace: record('addWorkspace', Promise.resolve(undefined)) as WebTemplateRailActions['addWorkspace'],
    discoverWorkspaces: record(
      'discoverWorkspaces',
      Promise.resolve({ unsupported: true }),
    ) as WebTemplateRailActions['discoverWorkspaces'],
    addDeclaredWorkspaces: record(
      'addDeclaredWorkspaces',
      Promise.resolve({ results: [] }),
    ) as WebTemplateRailActions['addDeclaredWorkspaces'],
    searchDirectories: record(
      'searchDirectories',
      Promise.resolve(['/work/dev/workspace/po', '/work/dev/workspace/docs']),
    ) as WebTemplateRailActions['searchDirectories'],
    listDirectory: record(
      'listDirectory',
      Promise.resolve({
        path: '/work/dev',
        parent: '/work',
        directories: ['/work/dev/workspace', '/work/dev/notes'],
      }),
    ) as WebTemplateRailActions['listDirectory'],
    removePendingSetup: record(
      'removePendingSetup',
      Promise.resolve(undefined),
    ) as WebTemplateRailActions['removePendingSetup'],
    openHome: record('openHome'),
    openSettings: record('openSettings'),
    renderSessionMenuItems: () => null,
  };
  return {
    rail: {
      workspaces: options.workspaces ?? defaultRailWorkspaces(),
      pluginContent: null,
      homeActive: options.homeActive ?? false,
      ...(options.addWorkspace === undefined ? {} : { addWorkspace: options.addWorkspace }),
      actions: { ...recorded, ...options.actions },
    },
    actions,
  };
}
