import { Button, Sheet, SheetContent, SheetTitle } from '@agimon-ai/po-web-components';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useReducer, useState } from 'react';

import { attentionTotals, classifyAttention } from '../_domain/attention';
import { assignFloor } from '../_domain/floor';
import { initialCamera, moveCamera } from '../_domain/pov';
import { CampBar } from './CampBar';
import { StudioStageView } from './StudioStageView';
import { StationRoster } from './StudioTwoDFloorView';
import type { StudioStation } from './StudioTwoDFloorView';

export function ShellTheme({ dark, children }: { dark?: boolean; children: ReactNode }) {
  return (
    <div
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      style={storyTheme(dark ? 'dark' : 'light')}
      className="min-h-screen w-screen bg-po-bg text-sm text-po-hi"
    >
      {children}
    </div>
  );
}

const order = ['Po', 'Mira', 'Tuck', 'Pip', 'Moth', 'Bram', 'Tuck-sub', 'CI-step', 'Milo', 'Sora'];
// Global rail order, including a general session after the nine eligible shortcuts.
const floor = assignFloor(order, [], [...order.filter((id) => id !== 'CI-step'), 'Notes']);
export const general: StudioStation = { id: 'Notes', name: 'Notes', slot: null, status: 'Idle', tone: 'neutral' };
export const stations = order.map((id) => {
  const card = classifyAttention({
    sessionId: id,
    activeId: 'Po',
    attach: id === 'Bram' ? 'offline' : 'attached',
    summary: {
      phase: 'idle',
      pendingApprovalCount: id === 'Moth' ? 2 : 0,
      activity: id === 'Pip' ? { tone: 'failed', attention: true } : undefined,
    },
    contributedCounts: id === 'Milo' ? new Map([['feedback', 1]]) : undefined,
  });
  const slot = floor.desks.indexOf(id);
  const station: StudioStation = {
    id,
    name: id,
    slot: slot < 0 ? null : slot,
    shortcut: floor.digits.get(id),
    tone: card.failed ? 'failure' : card.waiting ? 'attention' : id === 'Po' ? 'working' : 'neutral',
    status: card.failed
      ? 'Failed'
      : card.offline
        ? 'Offline (cached)'
        : id === 'Milo'
          ? 'Feedback requested'
          : card.waiting
            ? 'Approval requested'
            : id === 'Tuck-sub'
              ? 'Child of Tuck'
              : id === 'CI-step'
                ? 'Workflow step'
                : id === 'Po'
                  ? 'Working'
                  : 'Idle',
  };
  return { ...station, card };
});
export const workspaces = ['Harbour', 'Grove'];
export function Hud({
  workspace,
  onSwitch,
  items,
  children,
  dark = false,
  onSelect,
  onNew,
  onHome,
}: {
  workspace: string;
  onSwitch: (name: string) => void;
  items: typeof stations;
  children?: ReactNode;
  dark?: boolean;
  onSelect?: (id: string) => void;
  onNew?: () => void;
  onHome?: () => void;
}) {
  const [panel, setPanel] = useState<string>();
  const [recovery, onRecovery] = useState(false);
  const [camera, onCamera] = useReducer(moveCamera, initialCamera);
  const [selectedId, setSelected] = useState<string | null>(null);
  const totals = attentionTotals(items.map((item) => item.card));
  function select(id: string) {
    setPanel(undefined);
    if (onSelect) onSelect(id);
    else setSelected(id);
  }
  return (
    <div className="relative h-dvh w-full overflow-hidden bg-po-deep">
      <StudioStageView
        recovery={recovery}
        onRecovery={onRecovery}
        actors={items.slice(0, 8).map((item) => item.name)}
        camera={camera}
        onCamera={onCamera}
        night={dark}
        paused
        stations={items}
        selectedId={selectedId}
        onSelect={select}
      />
      <CampBar
        recovery={recovery}
        onSettings={() => setPanel('Settings')}
        requests={totals.waiting}
        chatting={!!selectedId}
        onHome={onHome ?? (() => setPanel('Home'))}
        onCrew={() => setPanel('Crew')}
        onNew={onNew ?? (() => setPanel('New session'))}
        onCamera={onCamera}
        onTools={() => setPanel('Tools')}
        onMore={() => setPanel('More')}
      />
      {selectedId && (
        <Button className="absolute bottom-8 left-4" onClick={() => setSelected(null)}>
          Close {selectedId}
        </Button>
      )}
      <Sheet
        open={!!panel}
        onOpenChange={(open) => {
          if (!open) setPanel(undefined);
        }}
      >
        <SheetContent side="left" aria-describedby={undefined} className="overflow-auto bg-po-panel p-4">
          <SheetTitle>{panel}</SheetTitle>
          {panel === 'Crew' && (
            <StationRoster stations={items} general={[general]} selectedId={selectedId} onSelect={select} />
          )}
          {panel === 'More' && (
            <>
              <p>{workspace}</p>
              {workspaces.map((name) => (
                <Button
                  key={name}
                  onClick={() => {
                    onSwitch(name);
                    setPanel(undefined);
                  }}
                >
                  {name}
                </Button>
              ))}
              {children}
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
