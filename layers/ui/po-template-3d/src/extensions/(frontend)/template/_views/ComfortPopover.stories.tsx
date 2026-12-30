import { useState } from 'react';

import type { Comfort, VerifiedOwnerSignal } from '../_domain/visuals';
import { ComfortControls } from './ComfortControls';
import { ComfortPhoneThemes } from './ComfortPhone.fixture';
import { GraphicsRecovery } from './StudioStageView';

function ComfortPopover({
  owner,
  lost = false,
  systemReduced = false,
}: {
  owner: VerifiedOwnerSignal;
  lost?: boolean;
  systemReduced?: boolean;
}) {
  const [comfort, setComfort] = useState<Comfort>({ motion: 'system', paused: false, light: 'theme' });
  const [failed, setFailed] = useState(lost);
  return (
    <div className="relative mx-auto max-w-sm bg-po-panel p-4">
      {failed && (
        <div className="h-48">
          <GraphicsRecovery onRetry={() => setFailed(false)} />
        </div>
      )}
      <ComfortControls owner={owner} comfort={comfort} setComfort={setComfort} reduced={systemReduced} />
    </div>
  );
}
export default {
  title: 'Templates/3D Studio/ComfortPopover',
  component: ComfortPopover,
  tags: ['style-system', 'mockup'],
};
const verified = { status: 'verified-account', ownerKey: 'studio-owner', authGeneration: 1 } as const;
export const Playground = {
  render: () => (
    <ComfortPhoneThemes>
      <ComfortPopover owner={verified} />
    </ComfortPhoneThemes>
  ),
};
export const VerifiedAccountScope = {
  render: () => (
    <ComfortPhoneThemes>
      <ComfortPopover owner={verified} systemReduced />
    </ComfortPhoneThemes>
  ),
};
export const BrowserLocalScope = {
  render: () => (
    <ComfortPhoneThemes>
      <ComfortPopover owner={{ status: 'local-only', authGeneration: 1 }} />
    </ComfortPhoneThemes>
  ),
};
export const UnresolvedHostedMemoryOnly = {
  render: () => (
    <ComfortPhoneThemes>
      <ComfortPopover owner={{ status: 'unresolved', authGeneration: 1 }} />
    </ComfortPhoneThemes>
  ),
};
export const WebGLContextLostRecovery = {
  render: () => (
    <ComfortPhoneThemes>
      <ComfortPopover owner={verified} lost />
    </ComfortPhoneThemes>
  ),
};
