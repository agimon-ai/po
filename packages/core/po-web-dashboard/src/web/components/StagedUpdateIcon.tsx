import { AlertIcon, CheckIcon, DownloadIcon, Spinner } from '@agimon-ai/po-web-components';
import type { ReactElement } from 'react';

import type { StagedUpdatePhase } from './StagedUpdate';

const PHASES: readonly StagedUpdatePhase[] = ['ready', 'applying', 'reloading', 'failed'];

function glyph(phase: StagedUpdatePhase): ReactElement {
  if (phase === 'applying') return <Spinner className="size-full" />;
  if (phase === 'reloading') return <CheckIcon aria-hidden className="size-full" />;
  if (phase === 'failed') return <AlertIcon aria-hidden className="size-full" />;
  return <DownloadIcon aria-hidden className="size-full" />;
}

/**
 * What the update control is doing, as one icon that changes in place: a download while an update waits, a spinner
 * while it is applied, a check once the page is about to reload, and an alert when it failed. Give it a size.
 */
export function StagedUpdateIcon({ phase, className = 'size-5' }: { phase: StagedUpdatePhase; className?: string }) {
  return (
    <span
      aria-hidden
      data-phase={phase}
      className={`grid shrink-0 ${phase === 'failed' ? 'text-po-red' : 'text-po-green'} ${className}`}
    >
      {PHASES.map((name) => (
        <span
          key={name}
          className={`col-start-1 row-start-1 size-full transition duration-200 motion-reduce:transition-none ${
            name === phase ? 'scale-100 opacity-100' : 'scale-50 opacity-0'
          }`}
        >
          {/* Only the current spinner turns; the others stay mounted so they can fade. */}
          {name === 'applying' && phase !== 'applying' ? null : glyph(name)}
        </span>
      ))}
    </span>
  );
}
