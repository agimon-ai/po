import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RepositoryInstructions,
  RepositoryInstructionsView,
} from '../../src/web/features/settings/RepositoryInstructions';
import { getWorkspace, setWorkspaceInstructions, type WorkspaceResult } from '../../src/web/lib/hubApi';
import { resetWorkspaces, workspacesStore } from '../../src/web/stores/workspacesStore';

const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void | (() => void)) => {
    effects.push(effect);
  },
}));
vi.mock('../../src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/hubApi')>()),
  getWorkspace: vi.fn(),
  setWorkspaceInstructions: vi.fn(),
}));

type ViewProps = Parameters<typeof RepositoryInstructionsView>[0];

// The node test environment has no DOM. Render hooks using React's server renderer,
// then drive the same presentation callbacks and explicitly run its HTTP effect.
function render(workspaceId: string): ViewProps {
  let view: ReactElement<ViewProps> | undefined;
  function Capture() {
    view = RepositoryInstructions({ workspaceId });
    return null;
  }
  renderToStaticMarkup(createElement(Capture));
  if (!view) throw new Error('Instructions did not render');
  return view.props;
}

function runEffect(): () => void {
  const effect = effects.pop();
  effects.length = 0;
  return effect?.() ?? (() => undefined);
}

function deferred() {
  let resolve!: (result: WorkspaceResult) => void;
  const promise = new Promise<WorkspaceResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

const workspace = (id: string, instructions?: string): WorkspaceResult => ({
  workspace: { id, root: '/shared-root', instructions },
});

beforeEach(() => {
  vi.mocked(getWorkspace).mockReset();
  vi.mocked(setWorkspaceInstructions).mockReset();
  effects.length = 0;
});
afterEach(() => resetWorkspaces());

describe('workspace instructions settings', () => {
  it('loads REST metadata rather than hub presence and enables explicit saving', async () => {
    vi.mocked(getWorkspace).mockResolvedValue(workspace('A', 'REST instructions'));
    expect(render('A').loading).toBe(true);
    runEffect();
    await flush();
    const view = render('A');
    expect(getWorkspace).toHaveBeenCalledWith('A');
    expect(view.value).toBe('REST instructions');
    expect(view.loading).toBe(false);
    expect(setWorkspaceInstructions).not.toHaveBeenCalled();
    const markup = renderToStaticMarkup(createElement(RepositoryInstructionsView, view));
    expect(markup).toContain('Applies to new and reopened sessions.');
    expect(markup).toContain('Save instructions');
  });

  it('saves A only, preserves sibling B draft during a late PATCH, and upserts the returned record', async () => {
    vi.mocked(getWorkspace).mockImplementation(async (id) => workspace(id, `${id} original`));
    render('A');
    runEffect();
    await flush();
    render('A').onChange('A draft');
    const pending = deferred();
    vi.mocked(setWorkspaceInstructions).mockReturnValue(pending.promise);
    render('A').onSave();
    expect(render('A').saving).toBe(true);
    render('A').onSave();
    expect(setWorkspaceInstructions).toHaveBeenCalledTimes(1);
    render('B');
    runEffect();
    await flush();
    render('B').onChange('B draft');
    pending.resolve(workspace('A', 'A draft'));
    await flush();
    expect(setWorkspaceInstructions).toHaveBeenCalledWith('A', 'A draft');
    expect(render('B').value).toBe('B draft');
    expect(render('B').saving).toBe(false);
    expect(render('A').value).toBe('A draft');
    expect(workspacesStore.state.byId.A?.instructions).toBe('A draft');
    expect(workspacesStore.state.byId.B).toBeUndefined();
  });

  it('retains the draft on failure and sends an empty string to clear', async () => {
    vi.mocked(getWorkspace).mockResolvedValue(workspace('A', 'original'));
    render('A');
    runEffect();
    await flush();
    render('A').onChange('');
    vi.mocked(setWorkspaceInstructions).mockResolvedValueOnce({ error: 'Step-up cancelled' });
    render('A').onSave();
    await flush();
    expect(render('A').value).toBe('');
    expect(render('A').error).toContain('Your changes are still here');
    expect(render('A').saving).toBe(false);
    vi.mocked(setWorkspaceInstructions).mockResolvedValueOnce(workspace('A'));
    render('A').onSave();
    await flush();
    expect(setWorkspaceInstructions).toHaveBeenLastCalledWith('A', '');
    expect(render('A').error).toBe('');
  });

  it('ignores stale GET responses after A to B to A switches', async () => {
    const oldA = deferred();
    vi.mocked(getWorkspace)
      .mockReturnValueOnce(oldA.promise)
      .mockResolvedValueOnce(workspace('B', 'B current'))
      .mockResolvedValueOnce(workspace('A', 'A current'));
    render('A');
    const cancelA = runEffect();
    cancelA();
    render('B');
    const cancelB = runEffect();
    await flush();
    expect(render('B').value).toBe('B current');
    cancelB();
    render('A');
    runEffect();
    await flush();
    render('A').onChange('A unsaved');
    oldA.resolve(workspace('A', 'A obsolete'));
    await flush();
    expect(render('A').value).toBe('A unsaved');
    expect(render('B').value).toBe('B current');
  });

  it('blocks editing and saving when the REST read fails', async () => {
    vi.mocked(getWorkspace).mockResolvedValue({ error: 'Offline' });
    render('A');
    runEffect();
    await flush();
    const view = render('A');
    expect(view.loading).toBe(true);
    expect(view.error).toContain('Offline');
    view.onSave();
    expect(setWorkspaceInstructions).not.toHaveBeenCalled();
    const markup = renderToStaticMarkup(createElement(RepositoryInstructionsView, view));
    expect(markup).toContain('Try again');
    expect(markup).toContain('disabled');
  });
});
