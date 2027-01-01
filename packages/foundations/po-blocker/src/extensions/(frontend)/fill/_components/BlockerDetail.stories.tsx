import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

const meta = { title: 'Web/Home/Blockers/Detail', tags: ['style-system', 'mockup'] };
export default meta;

function Target({ dark = false, stale = false }: { dark?: boolean; stale?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  const [changed, setChanged] = useState(stale);
  return (
    <main
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: dark ? 'dark' : 'light' }}
      className="min-h-screen w-screen bg-po-bg p-4 font-sans text-sm text-po-text"
    >
      <div className="mx-auto max-w-md space-y-4">
        <Button variant="ghost" className="min-h-11">
          ← Back to Tuck
        </Button>
        <section className="space-y-4 rounded-xl border border-po-border bg-po-panel p-4">
          <p>Studio · Release · Tuck</p>
          {changed ? (
            <>
              <h1 className="text-xl font-semibold text-po-hi">This request changed</h1>
              <p role="status">Nothing was sent. Refresh to review the latest draft.</p>
              <Button className="min-h-11 w-full" variant="primary" onClick={() => setChanged(false)}>
                Refresh request
              </Button>
            </>
          ) : (
            <>
              <p className="w-fit rounded-md bg-po-tint-magenta px-2 py-1 font-medium text-po-hi">
                Needs your approval
              </p>
              <h1 className="text-xl font-semibold text-po-hi">Publish release notes?</h1>
              <p>Tuck wants to post this draft to the public changelog. Anyone can read it.</p>
              <blockquote className="rounded-lg bg-po-bg p-3">
                <p className="mb-2 font-medium">Draft 42 · Revision 3</p>Version 2 adds offline reading. Save an article
                to read it without a connection.
              </blockquote>
              <p>Publication is paused. Other release checks can continue.</p>
              <p>Opening this request does not approve it. Publishing requires device verification.</p>
              <Button variant="primary" className="min-h-11 w-full">
                Review approval
              </Button>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
export const Playground = { render: () => <Target /> };
export const Detail = Playground;
export const DetailDark = { render: () => <Target dark /> };
export const Changed = { render: () => <Target stale /> };
