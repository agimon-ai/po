import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useState, type CSSProperties } from 'react';

import { MoveSessionDialog } from './MoveSessionDialog';

const destinations = [
  { id: 'acme', name: 'Acme', root: '/Users/dev/workspace/acme' },
  { id: 'marketing', name: 'Po marketing', root: '/Users/dev/workspace/po-marketing' },
];
type State = 'ready' | 'empty' | 'moving' | 'error' | 'running';

/** Real picker composition with deterministic states; no transfer request is sent. */
function MoveTarget({ state = 'ready', dark = false }: { state?: State; dark?: boolean }) {
  const [open, setOpen] = useState(true);
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  return (
    <div className="min-h-screen bg-po-bg p-6 text-po-text" style={themeCssVariables(theme) as CSSProperties}>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Move to workspace…
      </Button>
      {open ? (
        <MoveSessionDialog
          style={themeCssVariables(theme) as CSSProperties}
          name="agents"
          workspaceName="Platform"
          destinations={state === 'empty' ? [] : destinations}
          moving={state === 'moving'}
          blocked={state === 'running'}
          error={state === 'error' ? ' ' : undefined}
          onClose={() => setOpen(false)}
          onMove={() => undefined}
        />
      ) : null}
    </div>
  );
}

export const meta = {
  title: 'Web/Sessions/MoveSessionDialog',
  component: MoveTarget,
  tags: ['style-system', 'mockup'],
};
export default meta;
export const Playground = { render: () => <MoveTarget /> };
export const Dark = { render: () => <MoveTarget dark /> };
export const Empty = { render: () => <MoveTarget state="empty" /> };
export const Moving = { render: () => <MoveTarget state="moving" /> };
export const Failure = { render: () => <MoveTarget state="error" /> };
export const Running = { render: () => <MoveTarget state="running" /> };
