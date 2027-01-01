import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

const meta = { title: 'Web/OrganizationChart/Progress', tags: ['style-system', 'mockup'] };
export default meta;

function Target({ dark = false, week = false }: { dark?: boolean; week?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  const [weekly, setWeekly] = useState(week);
  const [review, setReview] = useState(false);
  return (
    <main
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: dark ? 'dark' : 'light' }}
      className="min-h-screen w-screen bg-po-bg p-4 font-sans text-sm text-po-text"
    >
      <div className="mx-auto max-w-md space-y-4">
        <h1 className="text-lg font-semibold text-po-hi">Organization chart</h1>
        <p className="border-l-2 border-po-border pl-3">Po · Coordinator</p>
        <button
          type="button"
          className="w-full space-y-1 rounded-xl border border-po-edge-teal bg-po-tint-teal p-3 text-left"
          aria-expanded={!review}
          onClick={() => setReview(false)}
        >
          <span className="flex items-center justify-between gap-2">
            <strong className="text-base text-po-hi">Tuck</strong>
            <span className="rounded-md bg-po-panel px-2 py-1 font-medium">1 needs you</span>
          </span>
          <span className="block">Release · 3 completed today · 1 waiting</span>
        </button>
        <section className="space-y-4 rounded-xl border border-po-border bg-po-panel p-4">
          {review ? (
            <>
              <Button variant="ghost" className="min-h-11" onClick={() => setReview(false)}>
                ← Back to Tuck
              </Button>
              <h2 className="text-lg font-semibold text-po-hi">Publish release notes?</h2>
              <p>Studio · Release · Draft 42 · Revision 3</p>
              <p>
                Public changelog: “Version 2 adds offline reading. Save an article to read it without a connection.”
              </p>
              <p>Nothing has been published. Approval requires device verification.</p>
            </>
          ) : (
            <>
              <h2 className="text-lg font-semibold text-po-hi">Tuck · Release</h2>
              <div className="space-y-2 rounded-lg bg-po-tint-magenta p-3">
                <h3 className="font-semibold text-po-hi">Publish release notes?</h3>
                <p>Public changelog · Draft 42 · Revision 3</p>
                <Button variant="primary" className="min-h-11 w-full" onClick={() => setReview(true)}>
                  Review request
                </Button>
              </div>
              <div role="group" aria-label="Progress period" className="flex gap-1">
                <Button
                  className="min-h-11 flex-1 aria-pressed:bg-po-tint-teal aria-pressed:underline"
                  variant={weekly ? 'ghost' : 'subtle'}
                  aria-pressed={!weekly}
                  onClick={() => setWeekly(false)}
                >
                  Today
                </Button>
                <Button
                  className="min-h-11 flex-1 aria-pressed:bg-po-tint-teal aria-pressed:underline"
                  variant={weekly ? 'subtle' : 'ghost'}
                  aria-pressed={weekly}
                  onClick={() => setWeekly(true)}
                >
                  This week
                </Button>
              </div>
              <dl aria-live="polite" className="grid grid-cols-2 gap-3">
                <div>
                  <dt>Completed tasks</dt>
                  <dd className="text-2xl font-semibold text-po-hi">{weekly ? 17 : 3}</dd>
                </div>
                <div>
                  <dt>Routine credits</dt>
                  <dd className="text-2xl font-semibold text-po-hi">{weekly ? 8 : 2}</dd>
                </div>
              </dl>
              <p>2 in progress · 1 awaiting return</p>
              <div className="space-y-1 border-t border-po-border pt-3">
                <h3 className="font-semibold text-po-hi">Objective · Offline reading</h3>
                <p>Needs a number</p>
                <p>Set a target for weekly readers.</p>
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
export const Playground = { render: () => <Target /> };
export const Today = Playground;
export const TodayDark = { render: () => <Target dark /> };
export const ThisWeek = { render: () => <Target week /> };
