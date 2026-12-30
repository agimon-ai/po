import { Badge, Button } from '@agimon-ai/po-web-components';

import { actionLabel, actionTime, liveDesktopView, speeds } from '../../_lib/liveDesktopView';
import type { LiveDesktopProps } from '../../_lib/liveDesktopView';

export function LiveDesktopView(props: LiveDesktopProps) {
  const { session, panel, stopStatus, onStop, onSpeed, onResume, resumeFailed, speedFailed } = props;
  const { name, title, paused, recording, owner, remaining, status, showResume, showSpeed, latest, history } =
    liveDesktopView(props);
  const speed = session.state.live?.cursorSpeed;
  const stopped = stopStatus === 'stopped';
  const warning = stopStatus === 'warning';
  const pending = stopStatus === 'pending';
  return (
    <section
      aria-label="Live Desktop"
      className="flex flex-col gap-3 rounded-lg border border-po-border-soft bg-po-panel p-4 text-base text-po-text"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-po-hi">Live Desktop</strong>
            {session.state.live && (
              <Badge tone={recording ? 'yellow' : 'neutral'}>{recording ? 'Recording' : 'Ephemeral'}</Badge>
            )}
          </div>
          <span>
            {name}
            {title && ' · ' + title}
          </span>
          <span role="status" className="text-sm text-po-dim">
            {stopped
              ? 'Stopped · Po no longer has access'
              : warning
                ? 'Stop not confirmed'
                : pending
                  ? 'Waiting for Stop confirmation'
                  : status + remaining}
          </span>
        </div>
        {!stopped && (
          <Button className="min-h-11" variant="danger-outline" disabled={pending} onClick={onStop}>
            {warning ? 'Retry Stop' : 'Stop'}
          </Button>
        )}
      </div>
      {warning && (
        <p role="alert" className="text-po-red">
          {props.stopFailed
            ? 'Stop could not be sent. Po may still have access. Retry Stop.'
            : 'No confirmation after 10 seconds. Po may still have access. Retry Stop.'}
        </p>
      )}
      {paused && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-po-border-soft pt-3">
          <p className="flex-1">
            {session.state.phase === 'sealed'
              ? 'Capture is sealed.'
              : owner
                ? 'You took over.'
                : 'The owner took over. Only they can resume.'}{' '}
            Voice cannot resume control.
          </p>
          {showResume && (
            <Button className="min-h-11" onClick={onResume}>
              Resume control
            </Button>
          )}
        </div>
      )}
      {resumeFailed && <p role="alert">Resume was not confirmed.</p>}
      {panel && speedFailed && <p role="alert">Speed change was not confirmed.</p>}
      {panel && showSpeed && (
        <label className="flex flex-wrap items-center justify-between gap-2">
          Cursor speed
          <select
            className="min-h-11 rounded-md border border-po-border bg-po-bg px-3"
            value={speed}
            disabled={props.canSetSpeed === false}
            onChange={(event) => onSpeed(event.target.value as (typeof speeds)[number])}
          >
            {speeds.map((value) => (
              <option key={value} value={value}>
                {value[0].toUpperCase() + value.slice(1)}
              </option>
            ))}
          </select>
        </label>
      )}
      {latest && (
        <div className="flex flex-col gap-1 border-t border-po-border-soft pt-3 text-sm">
          {panel && (
            <>
              <strong>Recent actions</strong>
              {history.map((action) => (
                <p key={action.timestamp}>
                  {actionTime(action.timestamp)} · {actionLabel(action)}
                  {action.outcome === 'uncertain' ? ' · Uncertain' : ''}
                </p>
              ))}
            </>
          )}
          <p>
            {latest.outcome === 'uncertain' ? (
              <>
                <span className="text-po-yellow">{panel ? actionTime(latest.timestamp) + ' · ' : ''}Uncertain</span>
                {latest.kind === 'press'
                  ? ' · Po tried to press a button. Check the result before repeating.'
                  : ' · Po tried an action. Check the result before repeating.'}
              </>
            ) : (
              <>
                {panel && actionTime(latest.timestamp) + ' · '}
                {actionLabel(latest)}
              </>
            )}
          </p>
        </div>
      )}
    </section>
  );
}
