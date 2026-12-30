import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';
const meta = { title: 'Web/Home/Blockers', tags: ['style-system', 'mockup'] };
export default meta;
function Blockers({
  attention = false,
  conflict = false,
  late = false,
}: {
  attention?: boolean;
  conflict?: boolean;
  late?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [review, setReview] = useState(false);
  const [notice, setNotice] = useState('');
  const stale = conflict && !notice;
  const theme = builtinTheme('po-one-light');
  return (
    <div
      className="w-full max-w-sm bg-po-bg p-4 font-sans text-po-text"
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: 'light' }}
    >
      {' '}
      {attention ? (
        <section className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
          <h2 className="font-semibold">Needs you · Publish release notes?</h2>
          <p>Review the public draft before Polo posts it.</p>
          {review && <p>“Version 2 adds offline reading.” · Public changelog</p>}
          {stale ? (
            <>
              <p>This decision changed. Nothing was sent.</p>
              <Button className="min-h-11" onClick={() => setNotice('Updated draft loaded. Review it again.')}>
                Refresh
              </Button>
            </>
          ) : (
            <Button className="min-h-11" onClick={() => setReview(!review)}>
              {review ? 'Hide draft' : 'Review draft'}
            </Button>
          )}
          {notice && <p>{notice}</p>}
        </section>
      ) : (
        <section className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
          <h2 className="font-semibold">{late ? 'Escalated · Build overdue' : 'Recovering · Build paused'}</h2>
          <p>Registry timeout blocks 3 sessions.</p>
          <p className="text-po-dim">Polo · 18 min blocked · Last attempt 09:42</p>
          <p className="text-po-dim">{late ? 'Retry limit reached · Owner notified' : 'Automatic retry at 09:47'}</p>
          {details && <p>Build, Test and Package share one registry connection. No files were published.</p>}
          <Button className="min-h-11" variant="outline" onClick={() => setDetails(!details)}>
            {details ? 'Hide details' : 'Details'}
          </Button>
        </section>
      )}
    </div>
  );
}
export const AttentionDecision = { render: () => <Blockers attention /> };
export const AttentionConflict = { render: () => <Blockers attention conflict /> };
export const TileShared = { render: () => <Blockers /> };
export const TileEscalated = { render: () => <Blockers late /> };
