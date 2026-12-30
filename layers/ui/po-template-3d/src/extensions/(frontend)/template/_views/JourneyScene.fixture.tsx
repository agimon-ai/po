import type { Journey } from './Journey.fixture';
import { createJourneyRenderer } from './JourneySceneRenderer.fixture';
import { JourneySceneView } from './JourneySceneView';
export function JourneyScene(props: Journey) {
  return (
    <JourneySceneView
      {...props}
      createRenderer={createJourneyRenderer}
      covered={!!props.panel && props.panel !== 'settings'}
      blocked={!!props.panel}
      onSettings={() => props.open('settings')}
    />
  );
}
