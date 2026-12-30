import { defineWebPlugin, type MessageContextCardRenderProps } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, LockIcon } from '@agimon-ai/po-web-components';
import { Store } from '@tanstack/store';
import { useState } from 'react';
import type { CSSProperties } from 'react';

import { HOST_SLOTS, installWebPlugins } from '../../lib/pluginRegistry.ts';
import { initialSessionState, type UserEntry } from '../../lib/sessionModel.ts';
import { Transcript } from './Timeline.tsx';

const meta = { title: 'Web/Session/Timeline authors', tags: ['style-system', 'mockup'] };
export default meta;

// Fixed sender snapshots. No participant requests or inferred authors in this target.
const entries: UserEntry[] = [
  { kind: 'user', id: 'owner', text: 'Please review this layout.', sender: { kind: 'human', name: 'Ada Lee' } },
  {
    kind: 'user',
    id: 'member',
    text: 'I will check the narrow screen.',
    sender: { kind: 'human', name: 'Morgan Chen' },
  },
  { kind: 'user', id: 'legacy', text: 'An older message without a recorded sender.' },
  {
    kind: 'user',
    id: 'photo',
    text: '',
    sender: { kind: 'human', name: 'Ada Lee' },
    images: [
      {
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAAAAAAk3WRTAAAAiUlEQVR4nO3UsQ2AMBAEQfefUQ5F0AslEGERgeCt52XNxhdMdG0vXvsb8BRgNMBogNE6cL3tXC1pAQICAgICAgICAs4IzA8QEBAQcC7gNiRAQEBAQEDAr8D8AAEBAWsBxxz1mzMHBAQEBAQEvALzAwQEBAQEBAQEBAQEBATMAFYNMBpgNMBo5YEHnj+Y2UkcIwEAAAAASUVORK5CYII=',
      },
    ],
  },
];

function Target({ dark = false, childThread = false }: { dark?: boolean; childThread?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  if (!theme) throw new Error('The timeline story theme is unavailable.');
  return (
    <div
      style={themeCssVariables(theme) as CSSProperties}
      className="flex h-screen w-screen flex-col bg-po-bg font-sans text-po-text"
    >
      <h1 className="px-6 py-4 text-lg font-semibold">Recorded senders</h1>
      <Transcript
        store={new Store({ ...initialSessionState, entries })}
        sessionId={null}
        empty={null}
        childThread={childThread}
      />
    </div>
  );
}
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const LegacyThread = { render: () => <Target childThread /> };

/** A stand-in for Author's message-context-card fill: the dashboard never imports po-author. */
function AuthorCaptureCard({ context }: MessageContextCardRenderProps) {
  const path = /Author document: (.+)/u.exec(context.body)?.[1] ?? context.label;
  const notes = context.body.match(/regionId:/gu)?.length ?? 0;
  return (
    <div className="flex h-full flex-col gap-2">
      <span className="truncate text-sm font-semibold text-po-hi">{path.split('/').at(-1)}</span>
      <span className="self-start rounded-full bg-po-tint-green px-2 py-0.5 text-xs text-po-green">
        {notes} notes sent
      </span>
    </div>
  );
}
const CAPTURE = [
  'Please address the attached feedback.\nRequest ID: 9f2c',
  'Referenced context "Author capture":\n\nAuthor document: visual-review/index.md\nregionId: "r1"\nregionId: "r2"\nregionId: "r3"',
  'Referenced context "Open tab":\n\nruntime.ts lines 120 to 140',
  'Tighten the hero spacing.',
].join('\n\n');
/* mockup: an Author capture and an unclaimed context item sent with a message, as cards in the top stack. */
export const AuthorContextCards = {
  tags: ['mockup'],
  render: () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'story-author',
        fills: [
          {
            slot: HOST_SLOTS.messageContextCard,
            id: 'author',
            data: {
              claims: (context: { body: string }) => context.body.includes('Author document:'),
              component: AuthorCaptureCard,
            },
          },
        ],
      }),
    ]);
    const theme = builtinTheme('po-one-light')!;
    return (
      <div style={themeCssVariables(theme) as CSSProperties} className="flex h-screen w-screen flex-col bg-po-bg">
        <Transcript
          store={
            new Store({
              ...initialSessionState,
              entries: [{ kind: 'user', id: 'capture', text: CAPTURE, sender: { kind: 'human', name: 'Ada Lee' } }],
            })
          }
          sessionId="story-session"
          empty={null}
        />
      </div>
    );
  },
};
function PeopleTimeline({ dark = false }: { dark?: boolean }) {
  const [solo, setSolo] = useState(false);
  const [share, setShare] = useState<'private' | 'preview' | 'shared'>('private');
  const copy = 'Please check the date in launch (session name only).';
  return (
    <main
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen bg-po-bg p-5 font-sans text-base text-po-text"
    >
      <section className="mx-auto max-w-2xl space-y-6">
        <header className="flex items-center justify-between border-b border-po-border pb-3">
          <h2 className="text-lg font-semibold">Release planning</h2>
          <Button variant="outline" onClick={() => setSolo(!solo)}>
            {solo ? 'Solo host' : 'Acme Cloud · Team'}
          </Button>
        </header>
        {['legacy', 'priya', 'viewer']
          .filter((id) => !solo || id === 'legacy')
          .map((id) => {
            const own = id === 'viewer' || solo;
            return (
              <article key={id} className="flex flex-col items-start gap-2 data-[own=true]:items-end" data-own={own}>
                <strong>{own ? 'You' : id === 'legacy' ? 'Sender not recorded' : 'Priya Shah'}</strong>
                <div className="max-w-lg space-y-2 rounded-xl border border-po-border bg-po-panel px-4 py-3">
                  {id !== 'legacy' && (
                    <p className="flex items-center gap-2 font-medium">
                      <LockIcon className="size-4" />
                      People only · Hidden from assistants
                    </p>
                  )}
                  <p className="text-lg leading-relaxed">
                    {id === 'legacy'
                      ? 'The launch window opens Thursday.'
                      : id === 'priya'
                        ? 'Legal still needs to review the announcement.'
                        : 'Please check the date in @session:launch.'}
                  </p>
                </div>
                {id === 'viewer' && share === 'private' && (
                  <Button variant="ghost" onClick={() => setShare('preview')}>
                    Share with assistant
                  </Button>
                )}
              </article>
            );
          })}
        {!solo && share !== 'private' && (
          <aside className="space-y-3 border-t border-po-border py-4" aria-live="polite">
            <h3 className="font-semibold">
              {share === 'preview' ? 'Share a copy with the assistant?' : 'You · Shared with assistant'}
            </h3>
            <p className="text-lg">{copy}</p>
            {share === 'preview' && (
              <>
                <p>
                  The assistant can use this copy in future replies. The session reference becomes plain text. No access
                  is granted. Priya’s note stays private.
                </p>
                <Button variant="primary" onClick={() => setShare('shared')}>
                  Share copy
                </Button>
                <Button variant="ghost" onClick={() => setShare('private')}>
                  Cancel
                </Button>
              </>
            )}
          </aside>
        )}
      </section>
    </main>
  );
}
export const PeopleOnlyAndAuthorShare = { render: () => <PeopleTimeline /> };
export const PeopleOnlyAndAuthorShareDark = { render: () => <PeopleTimeline dark /> };
