import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, Dot, Textarea } from '@agimon-ai/po-web-components';
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

// Step 7 targets only. No stores, requests, timers or runtime integration.
const meta = { title: 'Web/Session/Lifecycle design', tags: ['style-system', 'mockup'] };
export default meta;

const STATES = [
  {
    id: 'opening',
    label: 'Opening',
    detail: 'Po is opening this session.',
    activity: 'Restoring the session before work resumes.',
  },
  {
    id: 'waiting',
    label: 'Waiting for profile',
    detail: 'Po is waiting for the saved profile.',
    activity: 'Work will resume after the profile and startup checks are ready.',
  },
  {
    id: 'ready',
    label: 'Ready',
    detail: 'Startup checks passed. You can continue.',
    activity: 'Startup checks passed.',
  },
  {
    id: 'stopping',
    label: 'Stopping',
    detail: 'Po is stopping this session.',
    activity: 'Waiting for the session to stop.',
  },
  {
    id: 'failed',
    label: 'Could not open',
    detail: 'A startup check failed. The conversation is still available.',
    activity: 'Startup stopped before work could resume.',
  },
  {
    id: 'paused',
    label: 'Recovery paused',
    detail: 'Automatic recovery paused after repeated failures.',
    activity: 'Po will not keep reopening this session automatically.',
  },
] as const;
type State = { id: (typeof STATES)[number]['id']; label: string; detail: string; activity: string };
type Scheme = 'light' | 'dark';

function Status({ state }: { state: State }) {
  const progress = ['opening', 'waiting', 'stopping'].includes(state.id);
  return (
    <span
      data-failed={state.id === 'failed'}
      className="inline-flex items-center gap-2 text-sm text-po-dim data-[failed=true]:text-po-red"
    >
      <Dot tone={state.id === 'failed' ? 'red' : progress ? 'green' : 'neutral'} size="md" />
      {state.label}
    </span>
  );
}

function Surface({ state }: { state: State }) {
  const session = railSession({ id: state.id, name: 'Review component stories', status: state.label });
  return (
    <section aria-label={`${state.label} target`} className="overflow-hidden rounded-lg border border-po-border">
      <div className="flex flex-col md:flex-row">
        <nav aria-label={`${state.label} rail`} className="w-full shrink-0 bg-po-rail p-4 md:w-64">
          <p className="mb-3 text-sm text-po-dim">po / Sessions</p>
          <div className="rounded-lg border border-po-border p-3">
            <p className="mb-2 text-base font-semibold text-po-hi">{session.name}</p>
            <Status state={state} />
          </div>
        </nav>
        <div className="min-w-0 flex-1 bg-po-bg">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-po-border px-4 py-3">
            <h2 className="text-base font-semibold text-po-hi">{session.name}</h2>
            <Status state={state} />
          </header>
          <div className="flex flex-col gap-3 p-4">
            <aside aria-label="Session activity" className="flex flex-wrap items-center gap-3 text-sm text-po-dim">
              <span className="font-semibold text-po-text">Activity</span>
              <Status state={state} />
              <p>{state.activity}</p>
            </aside>
            <p className="text-base text-po-text">
              The recorded conversation stays available while the session changes state.
            </p>
            {state.id === 'ready' ? (
              <div className="flex items-end gap-3">
                <Textarea className="flex-1" aria-label="Message" placeholder="Message Po…" rows={2} />
                <Button variant="primary" disabled>
                  Send
                </Button>
              </div>
            ) : (
              <div
                aria-label="Dormant panel"
                className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-po-border bg-po-panel p-4"
              >
                <div className="min-w-0 flex-1">
                  <p
                    data-failed={state.id === 'failed'}
                    className="text-base font-semibold text-po-hi data-[failed=true]:text-po-red"
                  >
                    {state.label}
                  </p>
                  <p className="mt-1 text-sm text-po-dim">{state.detail}</p>
                </div>
                {state.id === 'failed' ? <Button variant="primary">Retry opening</Button> : null}
                {state.id === 'paused' ? <Button variant="outline">Wake session</Button> : null}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function Target({ scheme = 'light', state }: { scheme?: Scheme; state?: State }) {
  const theme = builtinTheme(scheme === 'light' ? 'po-one-light' : 'po-nord-dark')!;
  return (
    <main
      style={{ ...themeCssVariables(theme), colorScheme: scheme } as CSSProperties}
      className="flex min-h-screen w-screen flex-col gap-4 bg-po-bg p-4 font-sans text-po-text"
    >
      {(state ? [state] : STATES).map((item) => (
        <Surface key={item.id} state={item} />
      ))}
    </main>
  );
}

export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const Opening = { render: () => <Target state={STATES[0]} /> };
export const Waiting = { render: () => <Target state={STATES[1]} /> };
export const Ready = { render: () => <Target state={STATES[2]} /> };
export const Stopping = { render: () => <Target state={STATES[3]} /> };
export const Failed = { render: () => <Target state={STATES[4]} /> };
export const Paused = { render: () => <Target state={STATES[5]} /> };
export const WaitingProvider = {
  render: () => (
    <Target
      state={{
        ...STATES[1],
        label: 'Waiting for provider',
        detail: 'Po is waiting for the model provider to be ready.',
      }}
    />
  ),
};
export const WaitingPlugin = {
  render: () => (
    <Target
      state={{ ...STATES[1], label: 'Waiting for startup check', detail: 'Po is waiting for a plugin startup check.' }}
    />
  ),
};
