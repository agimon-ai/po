import { Button, Input } from '@agimon-ai/po-web-components';

import type { ReviewSheetProps } from '../_lib/storyReviewSheet';
const advisory =
  'Advisory check by Po. Human target approval is separate, and implementation always requires separate human authorization before coding or removing mockup.';
export function StoryReviewSheet(props: ReviewSheetProps) {
  const {
    title,
    subsystem,
    metadata,
    status,
    audit,
    frames,
    frame,
    setFrame,
    issues,
    index,
    select,
    selected,
    toggle,
    note,
    updateNote,
    category,
    outcome,
    reason,
    after,
    compare,
    approval,
    openApproval,
    inspection,
    preview,
    image,
    imageError,
    retryImage,
    pins,
    disabled,
    canRequest,
    busy,
    run,
  } = props;
  const issue = issues[index];
  const showIssues = issues.length > 0;
  const retrying = outcome === 'Requested (pending)' || outcome === 'Requested (failed)';
  return (
    <section className="w-full max-w-5xl overflow-hidden rounded-xl border border-po-border bg-po-panel shadow-md">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border px-6 py-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold text-po-hi">{title}</h1>
            <span className="rounded-md bg-po-rail px-2 py-1">{subsystem}</span>
          </div>
          <p className="mt-1 text-po-dim">{metadata}</p>
        </div>
        <strong className="rounded-md bg-po-rail px-3 py-2 font-medium text-po-hi">{status}</strong>
      </header>
      <div className="grid gap-6 p-6 md:grid-cols-2">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-po-hi">
              Frame {frame + 1} of {frames.length} · {frames[frame]}
            </h2>
            {compare && (
              <Button className="min-h-11" onClick={() => compare(!after)}>
                {after ? 'Show before' : 'Show after'}
              </Button>
            )}
          </div>
          {preview ?? (
            <div className="relative">
              {image ? (
                <>
                  <img className="block w-full" alt={frames[frame]} src={image} />
                  {pins?.map((pin) => (
                    <button
                      type="button"
                      key={pin.index}
                      aria-label={pin.message}
                      onClick={() => select(pin.index)}
                      style={pin.style}
                      className={index === pin.index ? 'absolute border-2 border-po-selected' : 'absolute'}
                    >
                      <span className="absolute -right-2 -top-3 grid size-6 place-items-center rounded-full bg-po-selected text-po-on-selected">
                        {pin.index + 1}
                      </span>
                    </button>
                  ))}
                </>
              ) : imageError ? (
                <Button onClick={retryImage}>Retry · {imageError}</Button>
              ) : (
                <p>Loading frame…</p>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {frames.map((name, i) => (
              <Button
                key={i}
                className="min-h-11 flex-1"
                variant={i === frame ? 'secondary' : 'outline'}
                aria-pressed={frame === i}
                onClick={() => setFrame(i)}
              >
                {i + 1} · {name}
              </Button>
            ))}
          </div>
          <p className="text-po-dim">{audit}</p>
        </div>
        <div className="space-y-3">
          {showIssues && (
            <>
              <div className="flex items-center justify-between">
                <h2 className="font-semibold text-po-hi">{category}</h2>
                <span className="rounded-md bg-po-rail px-2 py-1">{outcome}</span>
              </div>
              {issues.map((item, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={index === i}
                  onClick={() => select(i)}
                  className={
                    index === i
                      ? 'flex min-h-11 w-full items-center gap-3 rounded-md border border-po-selected bg-po-tint-green p-3 text-left'
                      : 'flex min-h-11 w-full items-center gap-3 rounded-md border border-po-border p-3 text-left'
                  }
                >
                  <span className="font-semibold text-po-hi">
                    {i + 1}. {item.title}
                  </span>
                  <span className="ml-auto rounded-full bg-po-panel px-2 py-1 text-xs">{item.measure}</span>
                </button>
              ))}
              {issue ? (
                <>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={selected} onChange={toggle} />
                    Include {issue.target} · {issue.frame} frame
                  </label>
                  <Input
                    className="w-full"
                    key={index}
                    aria-label="Anchored note"
                    value={note}
                    onChange={(event) => updateNote(event.target.value)}
                  />
                </>
              ) : (
                <p>No findings in this frame.</p>
              )}
              {reason && <p>{reason}</p>}
              {outcome === 'Open' || retrying ? (
                <Button
                  onClick={() => run?.('fix')}
                  variant="primary"
                  className="min-h-11 w-full"
                  disabled={!canRequest || disabled}
                >
                  {retrying ? 'Retry original request' : 'Ask Po to fix selected'}
                </Button>
              ) : (
                <Button
                  onClick={() => run?.(outcome.startsWith('Requested') ? 'confirm' : 'reopen')}
                  className="min-h-11 w-full"
                  disabled={disabled}
                >
                  {!outcome.startsWith('Requested') ? 'Reopen' : 'Confirm addressed'}
                </Button>
              )}
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => run?.('rerun')} className="min-h-11" disabled={busy}>
              Review again
            </Button>
            {showIssues && (
              <Button
                onClick={() => run?.('propose-rule')}
                className="min-h-11"
                disabled={disabled || !canRequest || retrying}
              >
                Propose style rule
              </Button>
            )}
          </div>
        </div>
      </div>
      <footer className="space-y-2 border-t border-po-border bg-po-rail px-6 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold text-po-hi">Target approval</h2>
          {openApproval ? (
            <Button onClick={openApproval} className="min-h-11">
              {approval}
            </Button>
          ) : (
            <span>{approval}</span>
          )}
        </div>
        {inspection && (
          <>
            <p>{inspection}</p>
          </>
        )}
        <p>{advisory}</p>
      </footer>
    </section>
  );
}
