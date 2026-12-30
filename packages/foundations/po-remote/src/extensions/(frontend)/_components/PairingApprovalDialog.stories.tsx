import type { RemoteAccessStateView } from '../../../types/remoteAccess';
import { PairingApprovalDialog, ApprovalView, type Proof } from './PairingApprovalDialog';
import { remoteView, seedRemoteStory } from './Remote.fixture';
import { StoryFrame } from './Story.fixture';

const meta = {
  title: 'Web/Remote/PairingApprovalDialog',
  component: PairingApprovalDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

const request = {
  id: 'story-pairing',
  userAgent: 'Example mobile browser with a long device identification string',
  edgeIp: '192.0.2.10',
  createdAt: '2026-09-01T10:00:00.000Z',
  expiresAt: '2026-09-01T10:03:00.000Z',
};

function onTunnel(tunnel: RemoteAccessStateView['settings']['tunnel']): RemoteAccessStateView {
  return { ...remoteView, status: 'on', settings: { ...remoteView.settings, tunnel }, pending: [request] };
}

function frame(showEdge = true, viaRelay = false) {
  return (
    <StoryFrame>
      <ApprovalView request={request} proof="legacy" seconds={180} showEdge={showEdge} viaRelay={viaRelay} />
    </StoryFrame>
  );
}

export const Playground = {
  render: () => {
    seedRemoteStory({ view: { ...remoteView, pending: [request] } });
    return frame();
  },
};
export const TunnelWithEdgeIp = {
  render: () => {
    seedRemoteStory({ view: onTunnel({ kind: 'named', hostname: 'po.example.com' }) });
    return frame();
  },
};
/** Tailscale strips the edge header, so the dialog has no address to report. */
export const TailscaleNoEdge = {
  render: () => {
    seedRemoteStory({ view: onTunnel({ kind: 'tailscale', hostname: 'laptop.tail1.ts.net' }) });
    return frame(false);
  },
};
/** Dual mode: a relay request arrives while a Cloudflare tunnel also runs; the wording follows the request. */
export const RelayRequest = {
  render: () => {
    seedRemoteStory({
      independent: true,
      view: { ...onTunnel({ kind: 'quick' }), pending: [] },
      relayView: { ...remoteView, status: 'on', transport: 'relay', pending: [request] },
    });
    return frame(false, true);
  },
};

function proposal(proof: Proof) {
  return {
    render: () => (
      <StoryFrame>
        <ApprovalView
          proof={proof}
          seconds={180}
          showEdge
          request={{
            ...request,
            approvalRef: 'A7K2',
            invitationGeneration: 4,
            comparisonCode: '482 631',
            commitmentBound: true,
            account: { issuer: 'https://cloud.example.com', org: 'org_studio', subject: 'usr_42' },
          }}
        />
      </StoryFrame>
    ),
  };
}
export const PersonalPairing = proposal('not_required');
export const ProofPending = proposal('pending');
export const ProofRetrying = proposal('proof_retrying');
export const Verified = proposal('verified');
export const ProofFailed = proposal('proof_failed');
export const Settled = proposal('settled');
export const Legacy = proposal('legacy');
