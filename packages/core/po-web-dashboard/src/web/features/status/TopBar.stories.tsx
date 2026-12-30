import { applyTheme, builtinTheme, THEME_ATTRIBUTE } from '@agimon-ai/po-theme';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogDescription,
  DialogFooter,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useState } from 'react';

import { storyTheme, StoryFrame, seedStorySession } from '../../components/Story.fixture.tsx';
import { TopBar } from './TopBar.tsx';

const meta = { title: 'Web/TopBar', component: TopBar, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedStorySession();
    return (
      <StoryFrame className="min-h-screen w-screen bg-po-bg">
        <TopBar
          navigationToggle="always"
          activityToggle="always"
          onShowSessions={() => undefined}
          onShowActivity={() => undefined}
        />
      </StoryFrame>
    );
  },
};

/** The renderer pins the light scheme and the peek portals to the body, so dark twins theme the document root. */
function Nord({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute(THEME_ATTRIBUTE);
    const theme = builtinTheme('po-nord-dark');
    if (theme === undefined) return;
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute(THEME_ATTRIBUTE);
      else root.setAttribute(THEME_ATTRIBUTE, previousName);
    };
  }, []);
  return children;
}

type Participation = 'on' | 'busy' | 'confirm' | 'pending' | 'off' | 'held';
function SharedHeader({ initial, scheme }: { initial: Participation; scheme: 'light' | 'dark' }) {
  const [state, set] = useState(initial);
  const [starter, asStarter] = useState(true);
  const [review, show] = useState(false);
  const [decision, decide] = useState('');
  const pending = state === 'pending',
    off = state === 'off';
  const theme = storyTheme(scheme);
  const header = (
    <main style={theme} className="min-h-screen w-screen bg-po-bg font-sans text-base text-po-hi">
      <header className="flex flex-wrap items-center gap-4 border-b border-po-border bg-po-panel p-4">
        <div className="mr-auto">
          <h1 className="font-semibold">Launch checklist</h1>
          <p className="text-sm text-po-dim">Shared with Acme Cloud (12 members)</p>
        </div>
        <details>
          <summary className="cursor-pointer text-sm text-po-green">2 here now · 3 active contributors</summary>
          <p className="py-2 text-sm">Here now: You, Priya · Also active: Ari</p>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={starter} onCheckedChange={(next) => asStarter(next === true)} /> Viewing as session
            starter
          </label>
        </details>
        <Button
          disabled={!starter || pending}
          onClick={() => {
            if (off) {
              set('held');
              decide('');
              show(false);
            } else set(state === 'busy' ? 'confirm' : 'off');
          }}
        >
          {off ? 'Turn assistant on' : pending ? 'Turning off…' : 'Turn assistant off'}
        </Button>
      </header>
      {!starter && <p className="p-3">Only the session starter can change assistant participation.</p>}
      <section aria-live="polite" className="mx-auto max-w-3xl space-y-4 p-4">
        <div className="space-y-2 rounded-lg bg-po-tint-green p-4">
          <h2 className="font-semibold">
            {pending
              ? 'Turning assistant off'
              : off
                ? 'Assistant off'
                : state === 'held'
                  ? 'Assistant on · Held messages'
                  : state === 'on'
                    ? 'Assistant on'
                    : 'Maya is working'}
          </h2>
          {pending ? (
            <>
              <p>Stopping Maya’s reply. People-only stays open. New assistant requests are paused.</p>
              <Button variant="ghost" onClick={() => set('off')}>
                Preview stop completion
              </Button>
            </>
          ) : off ? (
            <p>People-only is open. Maya cannot read these notes. Assistant requests and Ask once are paused.</p>
          ) : state === 'held' ? (
            <>
              <p>Nothing was sent automatically. Each author reviews their own messages.</p>
              <p className="text-sm">Priya · 1 awaiting her review</p>
              {decision ? (
                <p>{decision}</p>
              ) : review ? (
                <>
                  <p>You · Check the rollback steps.</p>
                  <div className="flex gap-2">
                    <Button variant="primary" onClick={() => decide('Your message was sent to Maya.')}>
                      Send to Maya
                    </Button>
                    <Button variant="ghost" onClick={() => decide('Your message was discarded.')}>
                      Discard
                    </Button>
                  </div>
                </>
              ) : (
                <Button onClick={() => show(true)}>Review yours (1)</Button>
              )}
            </>
          ) : (
            <p>{state === 'on' ? 'Maya is ready.' : 'Checking the deployment steps…'}</p>
          )}
        </div>
        <article className="border-l border-po-border pl-4">
          <strong>Priya Shah</strong> <span className="text-sm text-po-dim">People-only · 10:42</span>
          <p>Let’s confirm the release window before we publish.</p>
        </article>
      </section>
      <Dialog
        open={state === 'confirm'}
        onOpenChange={(open) => {
          if (!open) set('busy');
        }}
      >
        <DialogContent style={theme}>
          <DialogHeader>
            <div>
              <DialogTitle>Turn assistant off?</DialogTitle>
              <DialogDescription>
                Maya is checking the deployment steps. This stops the current reply but cannot undo completed actions.
                Queued messages will be held. People-only stays open.
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogFooter className="justify-end px-4 pb-4">
            <Button variant="ghost" onClick={() => set('busy')}>
              Keep on
            </Button>
            <Button variant="primary" onClick={() => set('pending')}>
              Turn off
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
  return scheme === 'dark' ? <Nord>{header}</Nord> : header;
}
export const HeaderSharedCloudContext = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="on" scheme="light" />,
};
export const HeaderSharedCloudContextDark = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="on" scheme="dark" />,
};
export const AssistantTurnOffBusyModal = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="confirm" scheme="light" />,
};
export const AssistantTurnOffBusyModalDark = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="confirm" scheme="dark" />,
};
export const AssistantTurningOffBanner = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="pending" scheme="light" />,
};
export const AssistantTurningOffBannerDark = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="pending" scheme="dark" />,
};
export const AssistantOffBanner = { tags: ['mockup'], render: () => <SharedHeader initial="off" scheme="light" /> };
export const AssistantOffBannerDark = { tags: ['mockup'], render: () => <SharedHeader initial="off" scheme="dark" /> };
export const AssistantOnHeldQueueBanner = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="held" scheme="light" />,
};
export const AssistantOnHeldQueueBannerDark = {
  tags: ['mockup'],
  render: () => <SharedHeader initial="held" scheme="dark" />,
};
