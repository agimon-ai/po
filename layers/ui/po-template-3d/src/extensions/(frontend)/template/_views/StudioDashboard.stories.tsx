import { Button } from '@agimon-ai/po-web-components';
import { StoryFrame } from '@agimon-ai/po-web-dashboard/testing';
import { PluginPage } from '@agimon-ai/po-web-dashboard/views';
import { useEffect, useRef, useState } from 'react';

import { classifyAttention } from '../_domain/attention';
import { assignFloor } from '../_domain/floor';
import { Hud, ShellTheme, stations, workspaces } from './StudioShell.fixture';

type Scenario = 'overview' | 'idle' | 'page' | 'removed' | 'final' | 'unknown';
function Dashboard({ scenario = 'overview', dark }: { scenario?: Scenario; dark?: boolean }) {
  const [workspace, setWorkspace] = useState(scenario === 'idle' || scenario === 'removed' ? 'Grove' : 'Harbour');
  const [route, setRoute] = useState<'page' | 'workspace' | 'home' | 'session'>(
    scenario === 'page' ? 'page' : scenario === 'unknown' ? 'home' : 'workspace',
  );
  const [notice, setNotice] = useState(
    scenario === 'unknown'
      ? 'Session not found'
      : scenario === 'removed' || scenario === 'final'
        ? 'Session Pip was removed'
        : '',
  );
  const [sessions, setSessions] = useState(() =>
    scenario === 'final'
      ? []
      : stations
          .filter((item) => scenario !== 'removed' || item.id !== 'Pip')
          .map((item) => ({ ...item, workspace: 'Harbour' })),
  );
  const [activeId, setActiveId] = useState('Po');
  const active = sessions.find((item) => item.id === activeId);
  const visible = sessions.filter((item) => item.workspace === workspace);
  const floor = assignFloor(
    visible.map((item) => item.id),
    Array.from({ length: 8 }, (_, slot) => visible.find((item) => item.slot === slot)?.id ?? null),
    sessions.map((item) => item.id).filter((id) => id !== 'CI-step'),
  );
  const items = visible.map((item) => {
    const slot = floor.desks.indexOf(item.id);
    return { ...item, slot: slot < 0 ? null : slot, shortcut: floor.digits.get(item.id) };
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const nextId = useRef(1);
  const onboarding = sessions.length === 0;
  function navigate(next: typeof route, target = workspace) {
    setNotice('');
    setWorkspace(target);
    setRoute(next);
  }
  function open() {
    dialog.current?.showModal();
  }
  useEffect(() => {
    if (onboarding || route !== 'workspace') return;
    function shortcut(event: KeyboardEvent) {
      if (event.ctrlKey && event.key.toLowerCase() === 't') {
        event.preventDefault();
        open();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [onboarding, route]);
  function create() {
    const id = onboarding ? 'Po' : 'Assistant ' + String(nextId.current++);
    const card = classifyAttention({ sessionId: id, activeId: id, attach: 'attached', summary: { phase: 'idle' } });
    setSessions([...sessions, { workspace, id, name: id, status: 'Idle', tone: 'neutral', slot: null, card }]);
    setActiveId(id);
    navigate('session');
    dialog.current?.close();
  }
  function select(id: string) {
    setActiveId(id);
    navigate('session');
  }
  const back = (
    <Button type="button" className="min-h-11 text-po-hi" onClick={() => navigate('workspace')}>
      Back to {workspace}
    </Button>
  );
  return (
    <ShellTheme dark={dark}>
      {notice && (
        <div
          aria-live="polite"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-po-border bg-po-panel p-3"
        >
          {notice}
          <Button className="min-h-11 text-po-hi" type="button" onClick={() => setNotice('')}>
            Dismiss
          </Button>
        </div>
      )}
      {onboarding ? (
        <section className="mx-auto mt-12 grid max-w-sm gap-4 rounded-xl border border-po-border bg-po-panel p-6">
          {/* Local first-run choice only. OnboardingFlow invokes provider discovery and live session creation. */}
          <h1 className="text-xl font-semibold">Welcome to Po</h1>
          <p>Start your first conversation in {workspace}.</p>
          <Button className="min-h-11" variant="primary" onClick={create}>
            Start with Po
          </Button>
        </section>
      ) : (
        <>
          {route === 'workspace' && (
            <Hud
              dark={dark}
              onNew={open}
              onSelect={select}
              onHome={() => navigate('home')}
              workspace={workspace}
              onSwitch={(name) => navigate('workspace', name)}
              items={items}
            >
              <Button className="min-h-11" onClick={() => navigate('page')}>
                Project brief
              </Button>
            </Hud>
          )}
          <main className="mt-3 grid gap-3">
            {route === 'home' ? (
              <>
                <h1 className="text-lg font-semibold">Home</h1>
                {workspaces.map((name) => (
                  <Button
                    type="button"
                    key={name}
                    className="min-h-11 text-po-hi"
                    onClick={() => navigate('workspace', name)}
                  >
                    {name} · {sessions.filter((item) => item.workspace === name).length} sessions
                  </Button>
                ))}
              </>
            ) : route === 'page' ? (
              <>
                <div>{back}</div>
                <StoryFrame className="rounded-xl bg-po-panel p-4">
                  <PluginPage pageId="brief" sessionId={null} workspaceId={workspace}>
                    <article className="grid gap-3">
                      <h1 className="text-lg font-semibold">Project brief</h1>
                      <p>{workspace} · Review the release notes and confirm the launch date.</p>
                    </article>
                  </PluginPage>
                </StoryFrame>
              </>
            ) : route === 'session' && active ? (
              <section className="grid justify-items-start gap-3 rounded-xl bg-po-panel p-4">
                {back}
                <h1 className="text-lg font-semibold">{active.name}</h1>
                <p>{active.status}</p>
                <Button
                  type="button"
                  className="min-h-11 text-po-hi"
                  onClick={() => {
                    setSessions(sessions.filter((item) => item.id !== active.id));
                    navigate('workspace', active.workspace);
                    setNotice('Session ' + active.name + ' was removed');
                  }}
                >
                  Remove session
                </Button>
              </section>
            ) : null}
          </main>
        </>
      )}
      <dialog
        ref={dialog}
        className="m-auto rounded-xl border border-po-border bg-po-panel p-5 text-po-hi"
        aria-label="New session"
      >
        <h2 className="mb-4 text-lg font-medium">New session in {workspace}</h2>
        <div className="flex gap-3">
          <Button className="min-h-11" onClick={() => dialog.current?.close()}>
            Cancel
          </Button>
          <Button variant="primary" className="min-h-11" onClick={create}>
            Start assistant
          </Button>
        </div>
      </dialog>
    </ShellTheme>
  );
}
export const meta = { title: 'Studio/StudioDashboard', component: Dashboard, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Dashboard scenario="overview" /> };
export const PlaygroundDark = { render: () => <Dashboard scenario="overview" dark /> };
export const IdleWorkspaceWithSiblingElsewhere = { render: () => <Dashboard scenario="idle" /> };
export const IdleWorkspaceWithSiblingElsewhereDark = { render: () => <Dashboard scenario="idle" dark /> };
export const WorkspacePluginPageAndReturn = { render: () => <Dashboard scenario="page" /> };
export const WorkspacePluginPageAndReturnDark = { render: () => <Dashboard scenario="page" dark /> };
export const MissingSessionParentFallback = { render: () => <Dashboard scenario="removed" /> };
export const MissingSessionParentFallbackDark = { render: () => <Dashboard scenario="removed" dark /> };
export const FinalSessionOnboardingRecovery = { render: () => <Dashboard scenario="final" /> };
export const FinalSessionOnboardingRecoveryDark = { render: () => <Dashboard scenario="final" dark /> };
export const UnknownSessionHome = { render: () => <Dashboard scenario="unknown" /> };
export const UnknownSessionHomeDark = { render: () => <Dashboard scenario="unknown" dark /> };
