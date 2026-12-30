import {
  QuietTurn,
  ResponseActivitySheet,
  ResponseActivitySurfaceContext,
  Timeline,
  releaseResponseActivitySurface,
  type TranscriptTurnRenderProps,
} from '@agimon-ai/po-web-dashboard/views';
import { useEffect, useId, useState } from 'react';

export function CampTurn(props: TranscriptTurnRenderProps) {
  return <QuietTurn {...props} showReadyCue={false} trailingWorkingRow />;
}

/** Keep the shared history pager, scroll anchor and live-tail behaviour. */
export function HudLines({ compact }: { compact: boolean }) {
  const [above, setAbove] = useState(false);
  const surfaceId = useId();
  useEffect(() => () => releaseResponseActivitySurface(surfaceId), [surfaceId]);
  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-col overflow-hidden"
      style={{
        flex: compact ? '0 1 calc(100dvh - 80px)' : '1 1 0%',
        maxHeight: 'calc(100dvh - 80px)',
        maskImage: compact && above ? 'linear-gradient(to bottom, transparent, black min(80px, 16%))' : undefined,
      }}
      onScrollCapture={(event) => {
        const node = event.target;
        if (node instanceof HTMLElement && node.hasAttribute('data-scroll-restoration-id')) {
          setAbove(node.scrollTop > 4);
        }
      }}
    >
      <ResponseActivitySurfaceContext.Provider value={surfaceId}>
        <Timeline
          dense={compact}
          renderTurn={CampTurn}
          showThinking={false}
          scrollerClassName="flex min-h-0 flex-col overflow-x-hidden overscroll-contain [&>*]:shrink-0 [&>*:first-child]:mt-auto"
        />
        <ResponseActivitySheet presentation="modal" />
      </ResponseActivitySurfaceContext.Provider>
      {above && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 backdrop-blur-sm"
          style={{ height: 'min(32px, 15%)', maskImage: 'linear-gradient(to bottom, black, transparent)' }}
        />
      )}
    </div>
  );
}
