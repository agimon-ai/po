import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import { VIEWER_STATES, type ViewerState } from './ios.fixture';
import { IosDeviceView } from './IosDeviceView';

function DeviceView({ initial = 'current', dark = false }: { initial?: ViewerState; dark?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const [state, setState] = useState<ViewerState>(initial);
  const [notice, setNotice] = useState('');
  const details = VIEWER_STATES[state];
  return (
    <div className="h-screen w-screen">
      <IosDeviceView
        name="iPhone 15 Pro · This session"
        status={details.status}
        note={details.note}
        frame={
          details.frame ? (
            <div
              aria-label="Illustrative Meadow app screen, not a device capture"
              className="flex aspect-[9/19] max-h-full max-w-full w-auto shrink-0 flex-col gap-5 overflow-hidden rounded-lg border border-po-border bg-po-panel p-5"
            >
              <p className="text-sm text-po-dim">Illustrative app screen</p>
              <h3 className="text-xl font-semibold text-po-hi">Meadow</h3>
              <p className="text-lg text-po-hi">A little space for today</p>
              <p className="text-sm text-po-dim">Your notes are ready whenever you are.</p>
              {['Morning walk', 'A good conversation', 'Something to remember'].map((label) => (
                <div key={label} className="border-b border-po-border py-3">
                  {label}
                </div>
              ))}
              <p className="mt-auto text-sm text-po-dim">Sample build 48</p>
            </div>
          ) : (
            <div className="flex min-h-48 w-full max-w-sm flex-1 items-center justify-center rounded-md border border-po-border p-6 text-center text-po-dim">
              {details.placeholder}
            </div>
          )
        }
        controls={
          <>
            <div className="flex flex-wrap justify-center gap-2" aria-label="Mockup state controls">
              <Button size="sm" variant="ghost" onClick={() => setState('retrying')}>
                Show retrying state
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setState('released')}>
                Show released state
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setState(initial)}>
                Reset mockup
              </Button>
            </div>
            {notice && (
              <p role="status" className="text-sm text-po-blue">
                {notice}
              </p>
            )}
          </>
        }
        onClose={() => setNotice('Mockup: the temporary tab would close. Session conversation stays available.')}
      />
    </div>
  );
}
const meta = { title: 'Ios/DeviceView', component: DeviceView, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <DeviceView /> };
export const Dark = { render: () => <DeviceView dark /> };
export const Connecting = { render: () => <DeviceView initial="connecting" /> };
export const Retrying = { render: () => <DeviceView initial="retrying" /> };
export const Hidden = { render: () => <DeviceView initial="hidden" /> };
export const InventoryError = { render: () => <DeviceView initial="inventory-error" /> };
export const CaptureUnavailable = { render: () => <DeviceView initial="capture-unavailable" /> };
export const Released = { render: () => <DeviceView initial="released" /> };
