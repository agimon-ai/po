import { Button } from '@agimon-ai/po-web-components';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useReducer, useState } from 'react';

import { initialCamera, moveCamera } from '../_domain/pov';
import { StudioStageView } from './StudioStageView';
import type { StudioStation } from './StudioTwoDFloorView';

const cast = ['Po', 'Mira', 'Tuck', 'Pip', 'Moth', 'Po', 'Moth', 'Pip', 'Milo'];
export function Stage({
  dark = false,
  night = dark,
  session,
  count = 5,
  moving = false,
  recovery = false,
  anonymous = false,
  orbit = false,
}: {
  dark?: boolean;
  night?: boolean;
  session?: string;
  count?: number;
  moving?: boolean;
  recovery?: boolean;
  anonymous?: boolean;
  orbit?: boolean;
}) {
  const [selectedId, onSelect] = useState(session ?? null);
  const [failed, setFailed] = useState(recovery);
  const [camera, onCamera] = useReducer(moveCamera, orbit ? { angle: 0.3, zoom: 1.1 } : initialCamera);
  const actors = cast.slice(0, count);
  const stations = actors.map((name, index): StudioStation => ({
    id: index < 5 || index === 8 ? name : name + index,
    name: anonymous ? '?' : name,
    status: 'Idle',
    tone: 'neutral',
    slot: index < 8 ? index : null,
  }));
  return (
    <div
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      style={storyTheme(dark ? 'dark' : 'light')}
      className="relative h-dvh w-screen bg-po-deep text-po-hi"
    >
      <StudioStageView
        recovery={failed}
        onRecovery={setFailed}
        actors={actors}
        camera={camera}
        onCamera={onCamera}
        night={night}
        paused={!moving}
        stations={stations}
        selectedId={selectedId}
        onSelect={onSelect}
      />
      {selectedId && (
        <Button className="absolute bottom-4 left-4 min-h-11" onClick={() => onSelect(null)}>
          Close {selectedId}
        </Button>
      )}
    </div>
  );
}
